import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { HostDetail, HostSummary, ReportResponse } from "@overwatch/protocol";
import { parseEnv } from "../src/env.ts";
import type { FetchLike } from "../src/http.ts";
import { enrolHost } from "../src/integrations/daemons/hosts.ts";
import { extractGeneric } from "../src/integrations/daemons/ingest.ts";
import { createReleaseMirror, createReleaseStore, targetFor } from "../src/releases.ts";
import { baseEnv, makeApp } from "./helpers.ts";

const json = { "content-type": "application/json" };
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const report = (extra: Record<string, unknown> = {}, daemonVersion = "0.1.0") => ({
  protocol: 1,
  sentAt: "2026-12-13T10:00:00Z",
  host: {
    hostname: "vega",
    os: "linux",
    osVersion: "12",
    kernel: "6.6",
    arch: "aarch64",
    model: null,
    cpuCount: 4,
    memTotalBytes: 8e9,
    bootTime: "2026-12-01T00:00:00Z",
    daemonVersion,
    roles: ["pi"],
    collectors: ["system"],
  },
  ...extra,
});

function seedRelease(dir: string, version: string, target = "aarch64-unknown-linux-musl") {
  const file = `overwatchd-${target}`;
  mkdirSync(join(dir, version), { recursive: true });
  writeFileSync(join(dir, version, file), "BINARY");
  writeFileSync(join(dir, version, `${file}.sig`), "c2lnbmF0dXJl\n");
  const sha256 = createHash("sha256").update("BINARY").digest("hex");
  writeFileSync(
    join(dir, version, "manifest.json"),
    JSON.stringify({ version, targets: { [target]: { file, sha256 } } }),
  );
}
const tmp = () => mkdtempSync(join(tmpdir(), "ow-rel-"));

describe("generic sections", () => {
  it("stores and returns unknown sections without failing the report", async () => {
    const { app, db } = await makeApp();
    const { token, hostId } = enrolHost(db, { name: "vega", roles: [], executor: false }, new Date());
    const res = await app.inject({
      method: "POST",
      url: "/api/daemon/v1/report",
      headers: { ...json, ...bearer(token) },
      payload: report({ fooBar: { a: 1, nested: { list: [true, null, "x"] } }, "Bad-Name": { a: 1 }, scalar: 5 }),
    });
    expect(res.statusCode).toBe(200);
    expect(ReportResponse.parse(res.json())).toEqual({ updateAvailable: false });
    const detail = HostDetail.parse((await app.inject({ method: "GET", url: `/api/hosts/${hostId}` })).json());
    expect(detail.genericSections).toHaveLength(1);
    expect(detail.genericSections[0]).toMatchObject({
      name: "fooBar",
      data: { a: 1, nested: { list: [true, null, "x"] } },
    });
    expect(detail.host.info?.collectors).toEqual(["system"]);
  });

  it("enforces name, shape, size and count limits per section", () => {
    const big = { blob: "x".repeat(300 * 1024) };
    const many = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`sec${String.fromCharCode(97 + i)}x`, { i }]),
    );
    const r = extractGeneric({
      "Bad-Name": { a: 1 },
      ok1: { a: 1 },
      big,
      list: [1],
      sys: "str",
      host: { ignored: true },
      ...many,
    });
    expect(r.sections.length).toBe(16);
    expect(r.sections.some((s) => s.name === "host")).toBe(false);
    expect(r.skipped.join("\n")).toMatch(/Bad-Name: invalid section name/);
    expect(r.skipped.join("\n")).toMatch(/big: larger than/);
    expect(r.skipped.join("\n")).toMatch(/list: not a JSON object/);
  });
});

describe("self-update", () => {
  it("maps os+arch to release targets", () => {
    expect(targetFor("linux", "aarch64")).toBe("aarch64-unknown-linux-musl");
    expect(targetFor("macos", "arm64")).toBe("aarch64-apple-darwin");
    expect(targetFor("linux", "riscv64")).toBeNull();
  });

  it("reports updateAvailable for a newer release, serves it, and flags outdated hosts", async () => {
    const dir = tmp();
    seedRelease(dir, "0.2.0");
    const { app, db } = await makeApp({ env: { ...baseEnv, DAEMON_RELEASES_DIR: dir } });
    const { token, hostId } = enrolHost(db, { name: "vega", roles: [], executor: false }, new Date());
    const post = (v: string) =>
      app.inject({
        method: "POST",
        url: "/api/daemon/v1/report",
        headers: { ...json, ...bearer(token) },
        payload: report({}, v),
      });
    expect(ReportResponse.parse((await post("0.1.0")).json()).updateAvailable).toBe(true);
    expect(ReportResponse.parse((await post("0.2.0")).json()).updateAvailable).toBe(false);
    await post("0.1.0");

    const q = "target=aarch64-unknown-linux-musl";
    expect((await app.inject({ method: "GET", url: `/api/daemon/v1/update?${q}&current=0.1.0` })).statusCode).toBe(401);
    const upd = await app.inject({
      method: "GET",
      url: `/api/daemon/v1/update?${q}&current=0.1.0`,
      headers: bearer(token),
    });
    expect(upd.json()).toMatchObject({
      version: "0.2.0",
      signature: "c2lnbmF0dXJl",
      path: "/api/daemon/v1/update/0.2.0/aarch64-unknown-linux-musl",
    });
    expect(
      (await app.inject({ method: "GET", url: `/api/daemon/v1/update?${q}&current=0.2.0`, headers: bearer(token) }))
        .statusCode,
    ).toBe(204);
    const bin = await app.inject({ method: "GET", url: upd.json().path, headers: bearer(token) });
    expect(bin.body).toBe("BINARY");

    for (const bad of ["../../etc/passwd", "0.2.0/../0.1.0", "9.9.9"]) {
      const r = await app.inject({
        method: "GET",
        url: `/api/daemon/v1/update/${encodeURIComponent(bad)}/aarch64-unknown-linux-musl`,
        headers: bearer(token),
      });
      expect(r.statusCode).toBeGreaterThanOrEqual(400);
    }
    expect(
      (await app.inject({ method: "GET", url: `/api/daemon/v1/update/0.2.0/evil-target`, headers: bearer(token) }))
        .statusCode,
    ).toBe(400);

    const hosts = z
      .object({ hosts: z.array(HostSummary) })
      .parse((await app.inject({ method: "GET", url: "/api/hosts" })).json());
    expect(hosts.hosts[0]).toMatchObject({ daemonVersion: "0.1.0", latestDaemonVersion: "0.2.0", outdated: true });
    const ov = (await app.inject({ method: "GET", url: "/api/overview" })).json();
    expect(ov.attention.some((a: { kind: string }) => a.kind === "daemon-outdated")).toBe(true);
    expect(hostId).toBeTruthy();
  });

  it("update-now is one-shot, audited, and cleared when the version changes", async () => {
    const dir = tmp();
    const { app, db } = await makeApp({ env: { ...baseEnv, DAEMON_RELEASES_DIR: dir } });
    const { token, hostId } = enrolHost(db, { name: "vega", roles: [], executor: false }, new Date());
    const post = (v: string) =>
      app.inject({
        method: "POST",
        url: "/api/daemon/v1/report",
        headers: { ...json, ...bearer(token) },
        payload: report({}, v),
      });
    expect(ReportResponse.parse((await post("0.1.0")).json()).updateAvailable).toBe(false);
    const res = await app.inject({ method: "POST", url: `/api/hosts/${hostId}/update` });
    expect(HostSummary.parse(res.json()).updateRequested).toBe(true);
    expect(ReportResponse.parse((await post("0.1.0")).json())).toEqual({ updateAvailable: true, updateNow: true });
    expect(ReportResponse.parse((await post("0.1.1")).json())).toEqual({ updateAvailable: false });
    expect(ReportResponse.parse((await post("0.1.1")).json()).updateAvailable).toBe(false);
    const audit = (await app.inject({ method: "GET", url: "/api/audit" })).json().entries;
    expect(audit.some((e: { kind: string }) => e.kind === "update")).toBe(true);
    expect((await app.inject({ method: "POST", url: "/api/hosts/nope/update" })).statusCode).toBe(404);
  });

  it("health reports the hub version and git sha", async () => {
    const { app } = await makeApp();
    const h = (await app.inject({ method: "GET", url: "/api/health" })).json();
    expect(h).toMatchObject({ ok: true, version: "0.1.0" });
    expect(h.gitSha).toMatch(/^[0-9a-f]{7,}$/);
  });
});

describe("release mirror", () => {
  const manifest = (v: string) =>
    JSON.stringify({
      version: v,
      targets: {
        "aarch64-unknown-linux-musl": {
          file: "overwatchd-aarch64-unknown-linux-musl",
          sha256: createHash("sha256").update("BIN").digest("hex"),
        },
      },
    });
  const forgeEnv = (dir: string) =>
    parseEnv({
      ...baseEnv,
      DAEMON_RELEASES_DIR: dir,
      DAEMON_RELEASE_REPO: "Projects/overwatch",
      FORGEJO_TOKEN: "tok",
      FORGES: JSON.stringify([{ name: "forge", kind: "forgejo", url: "https://git.test", tokenEnv: "FORGEJO_TOKEN" }]),
    });
  const asset = (name: string) => ({ name, browser_download_url: `https://git.test/dl/${name}` });

  function fetchFor(
    releases: string[],
    sigOk = true,
    binary = "BIN",
    prereleases: string[] = [],
  ): { fn: FetchLike; urls: string[] } {
    const urls: string[] = [];
    const fn: FetchLike = async (url, init) => {
      urls.push(url);
      expect(init.headers.authorization).toBe("token tok");
      const bytes = (s: string) => ({
        ok: true,
        status: 200,
        text: async () => s,
        arrayBuffer: async () => new TextEncoder().encode(s).buffer,
      });
      if (url.includes("/releases?")) {
        return bytes(
          JSON.stringify([
            { tag_name: "other-v9.0.0", assets: [] },
            ...prereleases.map((v) => ({
              tag_name: `daemon-v${v}`,
              prerelease: true,
              assets: [asset("manifest.json")],
            })),
            ...releases.map((v) => ({
              tag_name: `daemon-v${v}`,
              assets: [
                asset("manifest.json"),
                asset("overwatchd-aarch64-unknown-linux-musl"),
                asset("overwatchd-aarch64-unknown-linux-musl.sig"),
              ],
            })),
          ]),
        );
      }
      if (url.endsWith("manifest.json")) return bytes(manifest(releases[0] ?? ""));
      if (url.endsWith(".sig")) return bytes(sigOk ? "SIG" : "SIG");
      return bytes(binary);
    };
    return { fn, urls };
  }

  it("downloads the newest daemon-v release, verifies sha256, keeps two versions", async () => {
    const dir = tmp();
    seedRelease(dir, "0.0.8");
    seedRelease(dir, "0.0.9");
    const f = fetchFor(["0.1.0"]);
    const v = await createReleaseMirror(forgeEnv(dir), f.fn)?.sync();
    expect(v).toBe("0.1.0");
    expect(readdirSync(dir).toSorted()).toEqual(["0.0.9", "0.1.0"]);
    expect(createReleaseStore(dir).updateFor("aarch64-unknown-linux-musl", "0.0.9")?.signature).toBe("SIG");
    const again = fetchFor(["0.1.0"]);
    await createReleaseMirror(forgeEnv(dir), again.fn)?.sync();
    expect(again.urls).toHaveLength(1); // only the release list: nothing re-downloaded
  });

  it("ignores pre-releases (Linux signed, macOS not yet) even when newer", async () => {
    const dir = tmp();
    const f = fetchFor(["0.1.0"], true, "BIN", ["0.2.0"]);
    expect(await createReleaseMirror(forgeEnv(dir), f.fn)?.sync()).toBe("0.1.0");
    expect(f.urls.some((u) => u.includes("0.2.0"))).toBe(false);
  });

  it("rejects a binary whose sha256 does not match and leaves nothing behind", async () => {
    const dir = tmp();
    const f = fetchFor(["0.1.0"], true, "TAMPERED");
    await expect(createReleaseMirror(forgeEnv(dir), f.fn)?.sync()).rejects.toThrow(/sha256 mismatch/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("needs a forgejo entry in FORGES", () => {
    expect(() => parseEnv({ ...baseEnv, DAEMON_RELEASE_REPO: "a/b" })).toThrow(/FORGES/);
  });
});
