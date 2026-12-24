import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  HostDetail,
  PairResponse,
  PairStatus,
  PairingList,
  UnmonitoredList,
  type PairRequest,
} from "@overwatch/protocol";
import { computeUnmonitored } from "../src/discovery.ts";
import { renderInstallScript } from "../src/install-script.ts";
import { PAIRING_TTL_MS } from "../src/pairing.ts";
import { baseEnv, makeApp } from "./helpers.ts";

const json = { "content-type": "application/json" };
const info = {
  hostname: "newpi",
  os: "linux",
  osVersion: "12",
  kernel: "6.6",
  arch: "aarch64",
  model: "Raspberry Pi 5",
  cpuCount: 4,
  memTotalBytes: 8e9,
  bootTime: "2026-12-01T00:00:00Z",
  daemonVersion: "0.1.0",
  roles: ["pi"],
} as const;
const newSecret = () => randomBytes(32).toString("base64url");
const pairBody = (secret = newSecret(), code = "482193"): PairRequest => ({
  host: { ...info, roles: ["pi"] },
  code,
  secret,
});
const report = { protocol: 1, sentAt: "2026-12-13T10:00:00Z", host: info };

async function setup(start = new Date("2026-12-14T10:00:00Z")) {
  let t = start.getTime();
  const ctx = await makeApp({ now: () => new Date(t) });
  const advance = (ms: number) => (t += ms);
  const pair = (body: object = pairBody(), ip = "10.0.0.5") =>
    ctx.app.inject({ method: "POST", url: "/api/daemon/v1/pair", headers: json, payload: body, remoteAddress: ip });
  const poll = (id: string, secret: string) =>
    ctx.app.inject({ method: "GET", url: `/api/daemon/v1/pair/${id}`, headers: { authorization: `Bearer ${secret}` } });
  return { ...ctx, advance, pair, poll };
}

describe("pairing", () => {
  it("happy path: request, approve, token delivered exactly once, reports accepted", async () => {
    const { app, pair, poll } = await setup();
    const body = pairBody();
    const { pairingId } = PairResponse.parse((await pair(body)).json());
    expect(PairStatus.parse((await poll(pairingId, body.secret)).json())).toEqual({ status: "pending" });

    const list = PairingList.parse((await app.inject({ method: "GET", url: "/api/pairings" })).json());
    expect(list.pairings[0]).toMatchObject({
      id: pairingId,
      code: "482193",
      hostname: "newpi",
      model: "Raspberry Pi 5",
      sourceIp: "10.0.0.5",
      suggestedRoles: ["pi"],
    });
    const ov = (await app.inject({ method: "GET", url: "/api/overview" })).json();
    expect(ov.attention[0]).toMatchObject({ kind: "pairing-pending", severity: "critical" });

    const ok = await app.inject({
      method: "POST",
      url: `/api/pairings/${pairingId}/approve`,
      headers: json,
      payload: { roles: ["pi", "k3s"] },
    });
    expect(ok.statusCode).toBe(200);
    const first = PairStatus.parse((await poll(pairingId, body.secret)).json());
    if (first.status !== "approved") throw new Error("expected approved");
    expect(first.hubUrl).toContain("localhost");
    expect(PairStatus.parse((await poll(pairingId, body.secret)).json())).toEqual({ status: "expired" });

    const rep = await app.inject({
      method: "POST",
      url: "/api/daemon/v1/report",
      headers: { ...json, authorization: `Bearer ${first.token}` },
      payload: report,
    });
    expect(rep.statusCode).toBe(200);
    const hosts = (await app.inject({ method: "GET", url: "/api/hosts" })).json().hosts;
    expect(hosts[0]).toMatchObject({ name: "newpi", roles: ["pi", "k3s"] });
    expect(
      HostDetail.parse((await app.inject({ method: "GET", url: `/api/hosts/${hosts[0].id}` })).json()).host.name,
    ).toBe("newpi");
    const audit = (await app.inject({ method: "GET", url: "/api/audit" })).json().entries;
    expect(audit.some((e: { kind: string }) => e.kind === "pair")).toBe(true);
  });

  it("stores only hashes: the secret and the delivered token are not in the database", async () => {
    const { pair, poll, approveAll, sqlite } = await withApprove();
    const body = pairBody();
    const { pairingId } = PairResponse.parse((await pair(body)).json());
    await approveAll(pairingId);
    const tok = PairStatus.parse((await poll(pairingId, body.secret)).json());
    const dump =
      JSON.stringify(sqlite.prepare("select * from pairings").all()) +
      JSON.stringify(sqlite.prepare("select * from host_tokens").all());
    expect(dump).not.toContain(body.secret);
    if (tok.status === "approved") expect(dump).not.toContain(tok.token);
  });

  it("rejects wrong secrets (as unknown) and missing credentials", async () => {
    const { pair, poll, app } = await setup();
    const body = pairBody();
    const { pairingId } = PairResponse.parse((await pair(body)).json());
    expect((await poll(pairingId, newSecret())).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/daemon/v1/pair/${pairingId}` })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/daemon/v1/pair",
          headers: json,
          payload: { ...body, code: "12" },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("expires after an hour and can no longer be approved", async () => {
    const { pair, poll, advance, app } = await setup();
    const body = pairBody();
    const { pairingId } = PairResponse.parse((await pair(body)).json());
    advance(PAIRING_TTL_MS + 1000);
    expect(PairStatus.parse((await poll(pairingId, body.secret)).json())).toEqual({ status: "expired" });
    expect(
      (await app.inject({ method: "POST", url: `/api/pairings/${pairingId}/approve`, headers: json, payload: {} }))
        .statusCode,
    ).toBe(409);
  });

  it("rejection is final", async () => {
    const { pair, poll, app } = await setup();
    const body = pairBody();
    const { pairingId } = PairResponse.parse((await pair(body)).json());
    expect((await app.inject({ method: "POST", url: `/api/pairings/${pairingId}/reject` })).statusCode).toBe(200);
    expect(PairStatus.parse((await poll(pairingId, body.secret)).json())).toEqual({ status: "rejected" });
    expect(
      (await app.inject({ method: "POST", url: `/api/pairings/${pairingId}/approve`, headers: json, payload: {} }))
        .statusCode,
    ).toBe(409);
  });

  it("limits requests per IP (10/h) and pending pairings (20)", async () => {
    const { pair } = await setup();
    for (let i = 0; i < 10; i++) expect((await pair(pairBody(), "10.0.0.9")).statusCode).toBe(200);
    expect((await pair(pairBody(), "10.0.0.9")).statusCode).toBe(429);
    // 10 pending so far; ten more from other addresses reach the cap of 20
    for (let i = 0; i < 10; i++) expect((await pair(pairBody(), `10.0.1.${i}`)).statusCode).toBe(200);
    expect((await pair(pairBody(), "10.0.2.1")).statusCode).toBe(429);
  });

  it("names colliding hostnames uniquely", async () => {
    const { pair, app } = await setup();
    for (const ip of ["10.0.0.1", "10.0.0.2"]) {
      const { pairingId } = PairResponse.parse((await pair(pairBody(), ip)).json());
      await app.inject({ method: "POST", url: `/api/pairings/${pairingId}/approve`, headers: json, payload: {} });
    }
    expect(
      (await app.inject({ method: "GET", url: "/api/hosts" }))
        .json()
        .hosts.map((h: { name: string }) => h.name)
        .toSorted(),
    ).toEqual(["newpi", "newpi-2"]);
  });
});

async function withApprove() {
  const s = await setup();
  return {
    ...s,
    approveAll: (id: string) =>
      s.app.inject({ method: "POST", url: `/api/pairings/${id}/approve`, headers: json, payload: {} }),
  };
}

describe("not monitored", () => {
  const snapshots = {
    proxmox: {
      nodes: [{ node: "pve", status: "online", cpu: 0, maxcpu: 1, mem: 0, maxmem: 1, uptime: 1 }],
      // authentik matches its lease by name; bentopdf's lease has another name but the CTID's MAC.
      guests: [
        {
          vmid: 620,
          type: "lxc" as const,
          name: "authentik",
          node: "pve",
          status: "running",
          template: false,
          cpu: 0,
          maxcpu: 1,
          mem: 0,
          maxmem: 1,
          disk: 0,
          maxdisk: 1,
          netin: 0,
          netout: 0,
          uptime: 0,
          tags: [],
        },
        {
          vmid: 628,
          type: "lxc" as const,
          name: "bentopdf",
          node: "pve",
          status: "stopped",
          template: false,
          cpu: 0,
          maxcpu: 1,
          mem: 0,
          maxmem: 1,
          disk: 0,
          maxdisk: 1,
          netin: 0,
          netout: 0,
          uptime: 0,
          tags: [],
        },
      ],
      storage: [],
      tasks: [],
      nextId: null,
    },
    opnsense: null,
    forges: null,
    k3s: null,
    printer: null,
    printer3d: null,
    tailscale: {
      devices: [
        {
          id: "1",
          name: "mbp.ts.net",
          hostname: "mbp",
          os: "macOS",
          addresses: ["100.64.0.2"],
          online: true,
          lastSeen: null,
          authorized: true,
          keyExpiry: null,
          keyExpiryDisabled: true,
          updateAvailable: false,
          tags: [],
        },
        {
          id: "2",
          name: "nas.ts.net",
          hostname: "nas",
          os: "linux",
          addresses: ["100.64.0.9"],
          online: true,
          lastSeen: null,
          authorized: true,
          keyExpiry: null,
          keyExpiryDisabled: true,
          updateAvailable: false,
          tags: [],
        },
        {
          id: "3",
          name: "phone",
          hostname: "phone",
          os: "iOS",
          addresses: ["100.64.0.7"],
          online: true,
          lastSeen: null,
          authorized: true,
          keyExpiry: null,
          keyExpiryDisabled: true,
          updateAvailable: false,
          tags: [],
        },
        {
          id: "4",
          name: "build-box",
          hostname: "build-box",
          os: "linux",
          addresses: ["100.64.0.40"],
          online: false,
          lastSeen: null,
          authorized: true,
          keyExpiry: null,
          keyExpiryDisabled: true,
          updateAvailable: false,
          tags: [],
        },
      ],
    },
  };
  const opn = {
    system: { name: null, version: null },
    firmware: { status: "none", message: null, updatesAvailable: false, needsReboot: false },
    gateways: [],
    interfaces: [],
    unboundOverrides: [],
    services: [],
    caddy: { domains: [], subdomains: [], handles: [], accessLists: [] },
    keaLeases: [
      { ip: "10.100.50.50", mac: "aa:bb:cc:00:00:01", hostname: "vega.local.example.net", state: "0" },
      { ip: "10.100.50.51", mac: "aa:bb:cc:00:00:02", hostname: "pi-shed", state: "0" },
      { ip: "10.100.1.9", mac: "aa:bb:cc:00:00:03", hostname: null, state: "0" },
      { ip: "10.100.6.20", mac: "aa:bb:cc:00:00:20", hostname: "authentik", state: "0" }, // name match only
      { ip: "10.100.6.28", mac: "02:AB:CD:00:06:28", hostname: "pdf-tools", state: "0" },
      { ip: "10.100.220.25", mac: "00:7f:1d:00:00:03", hostname: "acme-smart-plug-3", state: "0" },
      { ip: "10.100.1.40", mac: "aa:bb:cc:00:00:40", hostname: "build-box", state: "0" },
      { ip: "10.100.1.41", mac: "aa:bb:cc:00:00:41", hostname: "pixel-7", state: "0" },
    ],
    keaReservations: [
      { uuid: "u", ip: "100.64.0.9", mac: "aa:bb:cc:00:00:09", hostname: "nas-reservation", description: null },
    ],
  };
  const run = (
    enrolled: { name: string; hostname: string | null; ips: string[] }[],
    dismissed: string[] = [],
    withOpn = true,
  ) =>
    computeUnmonitored({
      enrolled,
      snapshots: { ...snapshots, opnsense: withOpn ? opn : null },
      dismissed: new Set(dismissed),
      publicUrl: "https://ow.test",
      lanes: [{ node: "pve", vlan: 6, bridge: "vmbr2" }],
    });

  it("matches by hostname, then IP, and skips phones and unnamed leases", () => {
    const items = run([
      { name: "mbp", hostname: "MBP.local", ips: ["100.64.0.2"] },
      { name: "vega", hostname: null, ips: [] },
    ]);
    const names = items.map((i) => i.name);
    expect(names).not.toContain("mbp"); // hostname (case/domain-insensitive)
    expect(names).not.toContain("vega"); // kea hostname vega.local.example.net
    expect(names).not.toContain("phone"); // iOS cannot run a daemon
    expect(names).toEqual(["acme-smart-plug-3", "build-box", "nas", "nas-reservation", "pi-shed", "pixel-7", "pve"]);
  });

  it("leaves Proxmox guests to the Proxmox integration and marks DHCP-only entries as devices", () => {
    const items = run([]);
    const names = items.map((i) => i.name);
    expect(names).not.toContain("authentik"); // guest name matches its lease
    expect(names).not.toContain("pdf-tools"); // lease MAC is CTID 628's convention MAC (any case)
    const kinds = Object.fromEntries(items.map((i) => [i.name, [i.kind, i.installCommand === null]]));
    expect(kinds).toMatchObject({
      "acme-smart-plug-3": ["device", true],
      "nas-reservation": ["device", true],
      "pi-shed": ["candidate", false], // Pi subnet: a lease there is a daemon candidate
      "build-box": ["candidate", false], // offline Linux machine on Tailscale: a machine, not a device
      "pixel-7": ["device", true], // "pi" only as a whole word
      nas: ["candidate", false],
      pve: ["candidate", false],
    });
  });

  it("matches enrolled hosts by IP when the names differ", () => {
    const items = run([{ name: "storage", hostname: "storage", ips: ["100.64.0.9"] }]);
    expect(items.map((i) => i.name)).not.toContain("nas");
    expect(items.map((i) => i.name)).not.toContain("nas-reservation"); // same IP via Kea reservation
  });

  it("suggests roles and an install command; honours dismissals; works with any subset", () => {
    const items = run([]);
    expect(items.find((i) => i.name === "pve")).toMatchObject({
      suggestedRoles: ["pve"],
      installCommand: "curl -fsSL https://ow.test/install.sh | sh -s -- --roles pve",
    });
    expect(items.find((i) => i.name === "pi-shed")?.suggestedRoles).toEqual(["pi"]);
    expect(items.find((i) => i.name === "mbp")?.suggestedRoles).toEqual(["workstation"]);
    expect(run([], ["h:nas"]).map((i) => i.name)).not.toContain("nas");
    expect(run([], [], false).map((i) => i.name)).toEqual(["mbp", "nas", "pve"]);
    expect(
      computeUnmonitored({
        enrolled: [],
        lanes: [],
        snapshots: {
          proxmox: null,
          opnsense: null,
          forges: null,
          k3s: null,
          tailscale: null,
          printer: null,
          printer3d: null,
        },
        dismissed: new Set(),
        publicUrl: "x",
      }),
    ).toEqual([]);
  });

  it("serves the list and persists dismissals", async () => {
    const { app } = await setup();
    expect(
      UnmonitoredList.parse((await app.inject({ method: "GET", url: "/api/discovery/unmonitored" })).json()).items,
    ).toEqual([]);
    expect((await app.inject({ method: "POST", url: "/api/discovery/unmonitored/h:nas/dismiss" })).statusCode).toBe(
      200,
    );
    expect((await app.inject({ method: "POST", url: "/api/discovery/unmonitored/bad key/dismiss" })).statusCode).toBe(
      400,
    );
  });
});

describe("install.sh and bootstrap", () => {
  const key = "A7D+qe69hWecZEPDSNF8bUOH5Qk6Yy9oKjO3eMbwOmI=";

  it("templates the hub URL and release key with no placeholders left", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/install.sh" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("HUB_URL='http://localhost:8787'");
    expect(res.body).toContain(`PUBKEY_B64='${key}'`);
    expect(res.body).not.toContain("@@");
    expect(res.body).not.toContain("@D@");
    expect(res.body).toContain("pkeyutl -verify");
    expect(() => renderInstallScript("https://x", "short", { insecure: false })).toThrow();
  });

  it("is shellcheck-clean when shellcheck is installed", () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-sh-"));
    const file = join(dir, "install.sh");
    writeFileSync(file, renderInstallScript("https://overwatch.example.com", key, { insecure: false }));
    let available = true;
    try {
      execFileSync("shellcheck", ["--version"], { stdio: "ignore" });
    } catch {
      available = false;
    }
    if (available) expect(() => execFileSync("shellcheck", ["-s", "sh", file], { stdio: "pipe" })).not.toThrow();
    execFileSync("sh", ["-n", file]);
  });

  it("serves the latest mirrored binary, sha256 and signature without auth", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-rel-"));
    const t = "x86_64-unknown-linux-musl";
    mkdirSync(join(dir, "0.2.0"));
    writeFileSync(join(dir, "0.2.0", `overwatchd-${t}`), "BIN");
    writeFileSync(join(dir, "0.2.0", `overwatchd-${t}.sig`), "c2ln\n");
    const sha = "e0a8b5a6b3f1d2c4e0a8b5a6b3f1d2c4e0a8b5a6b3f1d2c4e0a8b5a6b3f1d2c4";
    writeFileSync(
      join(dir, "0.2.0", "manifest.json"),
      JSON.stringify({ version: "0.2.0", targets: { [t]: { file: `overwatchd-${t}`, sha256: sha } } }),
    );
    const { app } = await makeApp({ env: { ...baseEnv, DAEMON_RELEASES_DIR: dir } });
    expect((await app.inject({ method: "GET", url: `/api/daemon/v1/bootstrap/${t}` })).body).toBe("BIN");
    expect((await app.inject({ method: "GET", url: `/api/daemon/v1/bootstrap/${t}.sha256` })).body).toBe(`${sha}\n`);
    expect((await app.inject({ method: "GET", url: `/api/daemon/v1/bootstrap/${t}.sig` })).body).toBe("c2ln\n");
    expect((await app.inject({ method: "GET", url: "/api/daemon/v1/bootstrap/evil.sig" })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: "GET", url: "/api/daemon/v1/bootstrap/..%2Fetc" })).statusCode,
    ).toBeGreaterThanOrEqual(400);
  });
});
