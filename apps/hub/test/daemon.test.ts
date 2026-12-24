import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { DaemonReport } from "@overwatch/protocol";
import { executorJobs, metricSamples } from "../src/db/schema.ts";
import { enrolHost } from "../src/integrations/daemons/hosts.ts";
import { hashToken, hashesEqual } from "../src/integrations/daemons/tokens.ts";
import { makeApp } from "./helpers.ts";

const report = (hostname = "vega"): DaemonReport => ({
  protocol: 1,
  sentAt: "2026-12-13T10:00:00Z",
  host: {
    hostname,
    os: "linux",
    osVersion: "12",
    kernel: "6.6",
    arch: "aarch64",
    model: null,
    cpuCount: 4,
    memTotalBytes: 8e9,
    bootTime: "2026-12-01T00:00:00Z",
    daemonVersion: "0.1.0",
    roles: ["pi"],
  },
  system: {
    ok: true,
    cpuPercent: 10,
    perCorePercent: [10],
    load: [0.1, 0.1, 0.1],
    memUsedBytes: 1e9,
    swapUsedBytes: 0,
    swapTotalBytes: 0,
    disks: [{ mount: "/", fs: "ext4", totalBytes: 100, usedBytes: 50 }],
    net: [],
    temperaturesC: [],
    topProcesses: [],
    piThrottled: null,
  },
});

const json = { "content-type": "application/json" };
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

describe("daemon ingest", () => {
  it("rejects missing and wrong tokens, accepts a valid one", async () => {
    const { app, db } = await makeApp();
    const { token } = enrolHost(db, { name: "vega", roles: ["pi"], executor: false }, new Date());
    const url = "/api/daemon/v1/report";
    expect((await app.inject({ method: "POST", url, headers: json, payload: report() })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "POST", url, headers: { ...json, ...bearer("nope") }, payload: report() }))
        .statusCode,
    ).toBe(401);
    const ok = await app.inject({ method: "POST", url, headers: { ...json, ...bearer(token) }, payload: report() });
    expect(ok.statusCode).toBe(200);
    const hosts = (await app.inject({ method: "GET", url: "/api/hosts" })).json();
    expect(hosts.hosts[0]).toMatchObject({ name: "vega", online: true, cpuPercent: 10, diskMaxPercent: 50 });
  });

  it("validates the report body and accepts gzip", async () => {
    const { app, db } = await makeApp();
    const { token } = enrolHost(db, { name: "vega", roles: [], executor: false }, new Date());
    const headers = { ...json, ...bearer(token) };
    const bad = await app.inject({
      method: "POST",
      url: "/api/daemon/v1/report",
      headers,
      payload: { ...report(), protocol: 2 },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().issues.length).toBeGreaterThan(0);

    const gz = await app.inject({
      method: "POST",
      url: "/api/daemon/v1/report",
      headers: { ...headers, "content-encoding": "gzip" },
      payload: gzipSync(JSON.stringify(report())),
    });
    expect(gz.statusCode).toBe(200);
    const garbage = await app.inject({
      method: "POST",
      url: "/api/daemon/v1/report",
      headers: { ...headers, "content-encoding": "gzip" },
      payload: Buffer.from("not gzip"),
    });
    expect(garbage.statusCode).toBeGreaterThanOrEqual(400);
  });

  it("stores tokens only as hashes and compares in constant time", async () => {
    const { db, sqlite } = await makeApp();
    const { token } = enrolHost(db, { name: "h", roles: [], executor: false }, new Date());
    const stored = z
      .object({ token_hash: z.string() })
      .parse(sqlite.prepare("select token_hash from host_tokens").get());
    expect(stored.token_hash).toBe(hashToken(token));
    expect(stored.token_hash).not.toContain(token);
    expect(hashesEqual(hashToken("a"), hashToken("a"))).toBe(true);
    expect(hashesEqual(hashToken("a"), hashToken("b"))).toBe(false);
  });
});

describe("executor jobs", () => {
  const spec = {
    kind: "community-script.install" as const,
    app: "x",
    ctid: 604,
    hostname: "x",
    mac: "02:ab:cd:00:06:04",
  };

  it("hands a job only to the assigned executor host, and only that host may report", async () => {
    const { app, db } = await makeApp();
    const a = enrolHost(db, { name: "pve", roles: ["pve"], executor: true }, new Date());
    const b = enrolHost(db, { name: "pve2", roles: ["pve"], executor: true }, new Date());
    const plain = enrolHost(db, { name: "plain", roles: [], executor: false }, new Date());
    const id = crypto.randomUUID();
    db.insert(executorJobs)
      .values({ id, hostId: a.hostId, spec: JSON.stringify(spec), status: "queued", createdAt: new Date() })
      .run();

    expect(
      (await app.inject({ method: "GET", url: "/api/daemon/v1/jobs/next", headers: bearer(plain.token) })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/daemon/v1/jobs/next", headers: bearer(b.token) })).statusCode,
    ).toBe(204);
    const next = await app.inject({ method: "GET", url: "/api/daemon/v1/jobs/next", headers: bearer(a.token) });
    expect(next.statusCode).toBe(200);
    expect(next.json()).toMatchObject({ id, spec });
    expect(
      (await app.inject({ method: "GET", url: "/api/daemon/v1/jobs/next", headers: bearer(a.token) })).statusCode,
    ).toBe(204);

    const result = { jobId: id, status: "succeeded", exitCode: 0, logTail: "done", finishedAt: "2026-12-13T10:00:00Z" };
    const post = (token: string, body: object = result) =>
      app.inject({
        method: "POST",
        url: `/api/daemon/v1/jobs/${id}/result`,
        headers: { ...json, ...bearer(token) },
        payload: body,
      });
    expect((await post(b.token)).statusCode).toBe(404);
    expect((await post(a.token, { ...result, status: "bogus" })).statusCode).toBe(400);
    expect((await post(a.token)).statusCode).toBe(200);
    expect(db.select().from(executorJobs).where(eq(executorJobs.id, id)).get()?.status).toBe("succeeded");
    expect((await post(a.token)).statusCode).toBe(409);
  });

  it("validates path params", async () => {
    const { app, db } = await makeApp();
    const a = enrolHost(db, { name: "pve", roles: ["pve"], executor: true }, new Date());
    const res = await app.inject({
      method: "POST",
      url: "/api/daemon/v1/jobs/not-a-uuid/result",
      headers: { ...json, ...bearer(a.token) },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/hosts/has%20space" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/integrations/bogus" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/actions/plans/xyz" })).statusCode).toBe(400);
  });
});

describe("ignored volumes", () => {
  it("drops an ignored disk from summaries, details, alerts and metrics until restored", async () => {
    const { app, db } = await makeApp();
    const { hostId, token } = enrolHost(db, { name: "mbp", roles: [], executor: false }, new Date());
    const send = async () => {
      const r = report("mbp");
      if (!r.system?.ok) throw new Error("fixture has no system sample");
      r.system.disks.push({ mount: "/Volumes/Rex", fs: "apfs", totalBytes: 100e9, usedBytes: 99e9 });
      const res = await app.inject({
        method: "POST",
        url: "/api/daemon/v1/report",
        headers: { ...json, ...bearer(token) },
        payload: r,
      });
      expect(res.statusCode).toBe(200);
    };
    const state = async () => {
      const hosts = (await app.inject({ method: "GET", url: "/api/hosts" })).json();
      const detail = (await app.inject({ method: "GET", url: `/api/hosts/${hostId}` })).json();
      const overview = (await app.inject({ method: "GET", url: "/api/overview" })).json();
      return {
        max: hosts.hosts[0].diskMaxPercent,
        mounts: detail.system.disks.map((d: { mount: string }) => d.mount),
        ignored: detail.ignoredDisks.map((d: { mount: string }) => d.mount),
        alerts: overview.attention.filter((a: { kind: string }) => a.kind === "disk-full").length,
      };
    };
    const key = `host:${hostId}:/Volumes/Rex`;
    const toggle = (ignored: boolean) =>
      app.inject({ method: "POST", url: "/api/storage/ignored", headers: json, payload: { key, ignored } });

    await send();
    expect(await state()).toEqual({ max: 99, mounts: ["/", "/Volumes/Rex"], ignored: [], alerts: 1 });

    const res = await toggle(true);
    expect(res.json()).toEqual({ keys: [key] });
    expect((await toggle(true)).json()).toEqual({ keys: [key] }); // idempotent
    await send();
    expect(await state()).toEqual({ max: 50, mounts: ["/"], ignored: ["/Volumes/Rex"], alerts: 0 });
    const maxes = db.select().from(metricSamples).where(eq(metricSamples.series, "host.disk.max")).all();
    expect(maxes.map((m) => m.value)).toContain(50);

    expect((await toggle(false)).json()).toEqual({ keys: [] });
    expect(await state()).toMatchObject({ max: 99, ignored: [] });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/storage/ignored",
          headers: json,
          payload: { key: "x", ignored: true },
        })
      ).statusCode,
    ).toBe(400);
  });
});

describe("skills", () => {
  it("counts a duplicate per host by real folder: links and other hosts are not duplicates", async () => {
    const { app, db } = await makeApp();
    const skill = (name: string, path: string, realPath = path) => ({
      name,
      description: null,
      path,
      scope: "agents" as const,
      realPath,
    });
    const send = async (name: string, skills: ReturnType<typeof skill>[]) => {
      const { token } = enrolHost(db, { name, roles: [], executor: false }, new Date());
      const res = await app.inject({
        method: "POST",
        url: "/api/daemon/v1/report",
        headers: { ...json, ...bearer(token) },
        payload: { ...report(name), skills: { ok: true, skills } },
      });
      expect(res.statusCode).toBe(200);
    };
    await send("mbp", [skill("fd", "/a/fd"), skill("fd", "/c/fd", "/a/fd"), skill("x", "/a/x"), skill("x", "/o/x")]);
    await send("vega", [skill("fd", "/b/fd")]);
    const body = (await app.inject({ method: "GET", url: "/api/skills" })).json();
    expect(body.duplicates).toEqual([{ name: "x", paths: ["mbp:/a/x", "mbp:/o/x"] }]);
  });
});
