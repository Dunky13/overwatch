import { describe, expect, it } from "vitest";
import { ExecutionResult, HomelabView, Overview, Plan } from "@overwatch/protocol";
import { refreshAppReleases } from "../src/appReleases.ts";
import { unpackSnapshots } from "../src/attention.ts";
import { appReleases, executorJobs, hosts } from "../src/db/schema.ts";
import { computeFindings, relayFor, wakeSuggestions } from "../src/homelab.ts";
import { enrolHost, listHosts } from "../src/integrations/daemons/hosts.ts";
import { caddySites } from "../src/integrations/opnsense/index.ts";
import { saveOk } from "../src/integrations/store.ts";
import { fakeFetch, fullEnv, makeApp, pveInfo, seedMirror, seedSection } from "./helpers.ts";
import { jsonH, setup } from "./world.ts";

const lanes = [{ node: "pve", vlan: 6, bridge: "vmbr2" }];
const conf = (n: number, o: object = {}) => ({
  unprivileged: true,
  onboot: true,
  bridge: "vmbr2",
  vlan: 6,
  mac: `02:ab:cd:00:06:${n}`,
  ip: null,
  ...o,
});
const guest = (vmid: number, name: string, o: object = {}) => ({
  vmid,
  type: "lxc" as const,
  name,
  node: "pve",
  status: "running",
  cpu: 0,
  maxcpu: 1,
  mem: 0,
  maxmem: 1,
  disk: 0,
  maxdisk: 1,
  netin: 0,
  netout: 0,
  uptime: 1,
  template: false,
  tags: [],
  config: conf(vmid % 100),
  ...o,
});
const node = { node: "pve", status: "online", cpu: 0, maxcpu: 1, mem: 0, maxmem: 1, uptime: 1 };
const pve = (guests: ReturnType<typeof guest>[]) => ({ nodes: [node], guests, storage: [], tasks: [], nextId: null });
const site = (fqdn: string, host: string, gate: string | null) => ({ fqdn, gate, upstreams: [{ host, port: "80" }] });
const opn = (o: object = {}, sites: ReturnType<typeof site>[] = []) => ({
  system: { name: null, version: null },
  firmware: { status: "none", message: null, updatesAvailable: false, needsReboot: false },
  gateways: [],
  interfaces: [],
  unboundOverrides: [],
  services: [],
  caddy: { domains: [], subdomains: [], handles: [], accessLists: [], sites },
  keaLeases: [],
  keaReservations: [],
  ...o,
});

describe("caddy access gates", () => {
  const acl = (uuid: string, name: string, invert = "0") => ({ uuid, accesslistName: name, accesslistInvert: invert });
  const accessLists = [acl("lan", "LAN only"), acl("bad", "Blocked addresses", "1")];
  const gates = (
    subdomains: object[],
    handles: object[],
    domains: object[] = [{ uuid: "d", FromDomain: "*.x.io", accesslist: "lan" }],
  ) =>
    Object.fromEntries(
      caddySites({
        domains: domains.map((d) => ({ uuid: "d", ...d })),
        subdomains: subdomains.map((s) => ({ uuid: "s", reverse: "d", ...s })),
        handles: handles.map((h, i) => ({ uuid: `h${i}`, reverse: "d", subdomain: "s", ToDomain: "10.0.0.1", ...h })),
        accessLists,
      }).map((s) => [s.fqdn, s.gate]),
    );

  it("does not count the parent domain's access list for a subdomain", () => {
    expect(gates([{ FromDomain: "a.x.io" }], [{}])).toEqual({ "a.x.io": null });
    expect(gates([{ FromDomain: "a.x.io", accesslist: "lan" }], [{}])).toEqual({ "a.x.io": "LAN only" });
  });
  it("does not count an inverted list, and needs every path gated", () => {
    expect(gates([{ FromDomain: "a.x.io", accesslist: "bad" }], [{}])).toEqual({ "a.x.io": null });
    expect(gates([{ FromDomain: "a.x.io" }], [{ accesslist: "lan" }, {}])).toEqual({ "a.x.io": null });
    expect(gates([{ FromDomain: "a.x.io" }], [{ accesslist: "lan" }, { ForwardAuth: "1" }])).toEqual({
      "a.x.io": "LAN only",
    });
  });
  it("leaves out disabled sites and sites that serve nothing", () => {
    expect(gates([{ FromDomain: "a.x.io", enabled: "0" }], [{}])).toEqual({});
    expect(gates([{ FromDomain: "a.x.io" }], [{ enabled: "0" }])).toEqual({});
    expect(gates([{ FromDomain: "a.x.io" }], [{}], [{ FromDomain: "*.x.io", enabled: "0" }])).toEqual({});
  });
});

describe("findings", () => {
  const keys = (guests: ReturnType<typeof guest>[], o: object = {}, sites: ReturnType<typeof site>[] = []) =>
    computeFindings({ proxmox: pve(guests), opnsense: opn(o, sites) }, lanes).map((f) => f.key);

  it("is silent for a container that follows the rules behind a gated site", () => {
    expect(keys([guest(610, "app")], {}, [site("a.x.io", "10.100.6.10", "LAN only")])).toEqual([]);
  });
  it("reports an open site, and a site whose address nobody has", () => {
    const sites = [site("a.x.io", "10.100.6.10", null), site("gone.x.io", "10.100.6.44", "LAN only")];
    expect(keys([guest(610, "app")], {}, sites)).toEqual([
      "open:a.x.io:10.100.6.10:80",
      "dead-route:gone.x.io:10.100.6.44:80",
    ]);
    // A device with that address is alive, and an address outside the plan is never called dead.
    expect(keys([guest(610, "app")], { arp: [{ ip: "10.100.6.44", mac: "x", vendor: null }] }, sites)).toEqual([
      "open:a.x.io:10.100.6.10:80",
    ]);
    expect(keys([], {}, [site("nas.x.io", "10.100.6.120", "LAN only")])).toEqual([]);
  });
  it("names the container behind an open site, also when it is off its planned address", () => {
    const at = (g: ReturnType<typeof guest>, o: object = {}) =>
      computeFindings({ proxmox: pve([g]), opnsense: opn(o, [site("a.x.io", "10.100.6.10", null)]) }, lanes).find(
        (f) => f.kind === "open",
      )?.vmid;
    expect(at(guest(610, "app"))).toBe(610);
    const mac = "aa:bb:cc:00:11:22";
    const reserved = { keaReservations: [{ uuid: "r", ip: "10.100.6.10", mac, hostname: null }] };
    expect(at(guest(690, "moved", { config: conf(90, { mac }) }), reserved)).toBe(690);
    expect(at(guest(611, "other"), { arp: [{ ip: "10.100.6.10", mac: "x", vendor: null }] })).toBeNull();
  });
  it("does not call any route dead when Proxmox was not read", () => {
    const f = computeFindings({ proxmox: null, opnsense: opn({}, [site("a.x.io", "10.100.6.44", "g")]) }, lanes);
    expect(f).toEqual([]);
  });
  it("reports privileged containers, drift from the address plan and missing autostart", () => {
    const g = [
      guest(610, "priv", { config: conf(10, { unprivileged: false }) }),
      guest(611, "vlan", { config: conf(11, { vlan: null }) }),
      guest(612, "off", { config: conf(12, { onboot: false }) }),
      guest(613, "stopped", { status: "stopped", config: conf(13, { onboot: false }) }),
      guest(200, "outside", { config: conf(1, { vlan: null }) }),
      guest(614, "unread", { config: undefined }),
    ];
    expect(keys(g)).toEqual([
      "privileged:610:priv",
      "identity:611:vlan:pve:untagged:02:ab:cd:00:06:11",
      "autostart:612:off",
    ]);
  });
  it("is a new finding once the container, its network or the site's target is another one", () => {
    const mac = "bc:24:11:00:00:01";
    expect(keys([guest(610, "old", { config: conf(10, { mac }) })])).not.toEqual(
      keys([guest(610, "old", { config: conf(10, { mac, vlan: null }) })]),
    );
    expect(keys([guest(610, "old", { config: conf(10, { onboot: false }) })])).not.toEqual(
      keys([guest(610, "new", { config: conf(10, { onboot: false }) })]),
    );
    expect(keys([guest(610, "app")], {}, [site("a.x.io", "10.100.6.10", null)])).not.toEqual(
      keys([guest(610, "app")], {}, [site("a.x.io", "10.0.0.5", null)]),
    );
  });
  it("reports a stopped security service, not any stopped service", () => {
    const services = ["maltrail", "openvpn", "suricata"].map((name) => ({
      name,
      description: null,
      running: name === "suricata",
      locked: false,
    }));
    expect(keys([], { services })).toEqual(["service:maltrail"]);
  });
});

const system = (addresses: string[]) => ({
  ok: true,
  cpuPercent: 1,
  perCorePercent: [1],
  load: [0, 0, 0],
  memUsedBytes: 1,
  swapUsedBytes: 0,
  swapTotalBytes: 0,
  disks: [],
  net: [],
  temperaturesC: [],
  topProcesses: [],
  piThrottled: null,
  addresses,
});

describe("Wake-on-LAN", () => {
  const withHosts = async () => {
    const { db } = await makeApp();
    const now = new Date();
    const add = (name: string, roles: ("pve" | "workstation")[], addresses: string[]) => {
      const { hostId } = enrolHost(db, { name, roles, executor: false }, now);
      seedSection(db, hostId, "host", { ...pveInfo, hostname: name, roles });
      seedSection(db, hostId, "system", system(addresses));
      return hostId;
    };
    const laptop = add("laptop", ["workstation"], ["10.100.1.30/24"]);
    const nodeId = add("pve", ["pve"], ["10.100.1.15/24", "10.100.8.129/25"]);
    db.update(hosts).set({ lastSeenAt: now }).run();
    return { db, hosts: listHosts(db, now), laptop, nodeId };
  };

  it("sends from a host on the device's own network, the node before a laptop", async () => {
    const w = await withHosts();
    expect(relayFor("10.100.1.77", w.hosts)).toEqual({ hostId: w.nodeId, name: "pve", broadcast: "10.100.1.255" });
    expect(relayFor("10.100.8.200", w.hosts)?.broadcast).toBe("10.100.8.255");
    for (const ip of ["10.100.8.5", "10.100.2.5", "10.100.1.255", "10.100.1.0"])
      expect(relayFor(ip, w.hosts), ip).toBeNull();
    expect(
      relayFor(
        "10.100.1.77",
        w.hosts.map((h) => ({ ...h, summary: { ...h.summary, online: false } })),
      ),
    ).toBeNull();
  });

  it("suggests real devices only, once each, with the best name known", async () => {
    const w = await withHosts();
    const snap = {
      ...unpackSnapshots([]),
      proxmox: pve([guest(610, "app"), guest(200, "legacy", { config: conf(1, { mac: "00:11:22:00:00:09" }) })]),
      opnsense: opn({
        keaReservations: [
          { uuid: "u", ip: "10.100.1.50", mac: "2c:f0:5d:00:00:01", hostname: "desktop", description: null },
        ],
        keaLeases: [
          { ip: "10.100.1.50", mac: "2c:f0:5d:00:00:01", hostname: "desktop-win", state: "0" },
          { ip: "10.100.1.54", mac: "02:ab:cd:00:06:54", hostname: "removed", state: "0" }, // container that is gone
          { ip: "10.100.1.51", mac: "bc:24:11:00:00:01", hostname: "vm", state: "0" },
          { ip: "10.100.1.52", mac: "da:a1:19:00:00:01", hostname: "phone", state: "0" }, // random address
          { ip: "10.100.1.53", mac: "00:11:22:00:00:09", hostname: null, state: "0" }, // guest NIC
          { ip: "10.100.1.55", mac: "00:11:22:00:00:55", hostname: "saved", state: "0" },
          { ip: "10.100.2.9", mac: "00:11:22:00:00:29", hostname: "elsewhere", state: "0" }, // no relay there
        ],
        arp: [
          { ip: "10.100.1.60", mac: "00:11:32:00:00:01", vendor: "Synology" },
          { ip: "10.100.1.15", mac: "00:11:32:00:00:02", vendor: "Dell" }, // the node itself
          { ip: "10.100.1.61", mac: "(incomplete)", vendor: null },
        ],
      }),
    };
    expect(wakeSuggestions(snap, w.hosts, lanes, new Set(["00:11:22:00:00:55"]))).toEqual([
      { name: "desktop", ip: "10.100.1.50", mac: "2c:f0:5d:00:00:01", vendor: null },
      { name: "Synology", ip: "10.100.1.60", mac: "00:11:32:00:00:01", vendor: "Synology" },
    ]);
  });

  it("saves a device once, wakes it through a host on its network and removes it", async () => {
    const s = await setup({}, { ...fullEnv, OVERWATCH_DRY_RUN: "false" });
    const post = (url: string, payload: object) => s.app.inject({ method: "POST", url, headers: jsonH, payload });
    const device = { name: "desktop", mac: "2C:F0:5D:00:00:01", ip: "10.100.1.50" };
    expect((await post("/api/homelab/devices", { ...device, mac: "nope" })).statusCode).toBe(400);
    const [saved] = HomelabView.parse((await post("/api/homelab/devices", device)).json()).devices;
    expect(saved).toMatchObject({ mac: "2c:f0:5d:00:00:01", relay: null });
    expect((await post("/api/homelab/devices", device)).statusCode).toBe(409);
    expect((await s.plan("device.wake", { deviceId: saved?.id })).statusCode).toBe(409); // nobody on that network

    seedSection(s.db, s.pveHost.hostId, "system", system(["10.100.1.15/24"]));
    s.db.update(hosts).set({ lastSeenAt: new Date() }).run();
    const p = Plan.parse((await s.plan("device.wake", { deviceId: saved?.id })).json());
    const r = ExecutionResult.parse((await s.execute(p.id, { confirmation: "desktop" })).json());
    expect(r.status).toBe("succeeded");
    const job = s.db.select().from(executorJobs).get();
    expect(job?.hostId).toBe(s.pveHost.hostId);
    expect(JSON.parse(job?.spec ?? "")).toEqual({
      kind: "wake",
      mac: "2c:f0:5d:00:00:01",
      broadcast: "10.100.1.255",
    });
    const gone = await s.app.inject({ method: "DELETE", url: `/api/homelab/devices/${saved?.id}` });
    expect(HomelabView.parse(gone.json()).devices).toEqual([]);
  });
});

const updates = (guests: object[]) => ({ ok: true, checkedAt: "2026-12-20T00:00:00Z", guests });
const checked = (vmid: number, o: object = {}) => ({
  vmid,
  os: { id: "debian", pending: 5, security: 2, listsAt: null, rebootRequired: false },
  app: { slug: "actualbudget", version: "v1.0.0", repo: "acme/budget" },
  error: null,
  ...o,
});

describe("updates and the homelab view", () => {
  const release = (tag: string) =>
    fakeFetch(() => ({ body: { tag_name: tag, html_url: "https://github.com/acme/budget/releases/1" } }));

  it("combines what the daemon found with the latest release, and explains unchecked nodes", async () => {
    const s = await setup();
    saveOk(s.db, { id: "proxmox", data: pve([guest(610, "budget"), guest(611, "new")]) }, new Date());
    const view = async () => HomelabView.parse((await s.app.inject({ method: "GET", url: "/api/homelab" })).json());
    expect((await view()).updates).toMatchObject({ guests: [], unchecked: [{ node: "pve", guests: 2 }] });

    // 699 was removed from Proxmox after the check.
    seedSection(s.db, s.pveHost.hostId, "guestUpdates", updates([checked(610), checked(699)]));
    await refreshAppReleases(s.db, "https://api.github.com", release("v1.1.0").fn, new Date());
    const v = await view();
    expect(v.updates.unchecked).toEqual([]);
    expect(v.updates.guests).toHaveLength(1);
    expect(v.updates.guests[0]).toMatchObject({ name: "budget", appUpdate: true, latest: { version: "1.1.0" } });
    expect(v.lanes[0]).toMatchObject({ node: "pve", bridge: "vmbr2", next: null }); // OPNsense not polled yet

    saveOk(s.db, { id: "opnsense", data: opn() }, new Date());
    expect((await view()).lanes[0]).toMatchObject({
      unavailable: null,
      next: { ctid: 604, ip: "10.100.6.4", mac: "02:ab:cd:00:06:04", reclaims: null },
    });
    const o = Overview.parse((await s.app.inject({ method: "GET", url: "/api/overview" })).json());
    expect(o.attention.map((a) => a.kind)).toEqual(
      expect.arrayContaining(["guest-security-updates", "guest-app-updates"]),
    );
  });

  it("rechecks a release after six hours and keeps the known one when GitHub fails", async () => {
    const s = await setup();
    seedSection(s.db, s.pveHost.hostId, "guestUpdates", updates([checked(610)]));
    const at = (h: number) => new Date(Date.UTC(2026, 11, 20, h));
    const version = () => s.db.select().from(appReleases).get()?.version;
    const same = release("v1.0.0");
    await refreshAppReleases(s.db, "https://api.github.com", same.fn, at(0));
    await refreshAppReleases(s.db, "https://api.github.com", same.fn, at(5));
    expect(same.calls).toHaveLength(1);
    await refreshAppReleases(s.db, "https://api.github.com", fakeFetch(() => ({ status: 500, body: "" })).fn, at(6));
    expect(version()).toBe("1.0.0");
  });

  it("accepting a finding takes it out of Attention and is audited", async () => {
    const s = await setup();
    saveOk(
      s.db,
      { id: "proxmox", data: pve([guest(610, "p", { config: conf(10, { unprivileged: false }) })]) },
      new Date(),
    );
    const kinds = async () =>
      Overview.parse((await s.app.inject({ method: "GET", url: "/api/overview" })).json()).attention.map((a) => a.kind);
    const ack = (key: string, acknowledged: boolean) =>
      s.app.inject({
        method: "POST",
        url: "/api/homelab/findings",
        headers: jsonH,
        payload: { key, acknowledged },
      });
    expect(await kinds()).toContain("homelab-privileged");
    const v = HomelabView.parse((await ack("privileged:610:p", true)).json());
    expect(v.findings).toMatchObject([{ key: "privileged:610:p", acknowledged: true }]);
    expect(await kinds()).not.toContain("homelab-privileged");
    await ack("privileged:610:p", false);
    expect(await kinds()).toContain("homelab-privileged");
    expect((await ack("privileged:999", true)).statusCode).toBe(404);
    const audit = (await s.app.inject({ method: "GET", url: "/api/audit" })).json().entries;
    expect(audit.filter((e: { kind: string }) => e.kind === "dismiss")).toHaveLength(2);
  });
});

describe("guest.update", () => {
  const resources = [
    { type: "lxc", vmid: 610, name: "budget", node: "pve", status: "running" },
    { type: "lxc", vmid: 611, name: "notes", node: "pve", status: "running" },
    { type: "lxc", vmid: 612, name: "off", node: "pve", status: "stopped" },
    { type: "lxc", vmid: 710, name: "far", node: "other", status: "running" },
    { type: "storage", storage: "local-lvm", node: "pve", status: "available", disk: 90, maxdisk: 100 },
  ];
  const live = { ...fullEnv, OVERWATCH_DRY_RUN: "false" };

  it("plans one snapshotted update per container on its own node, with the risks named", async () => {
    const s = await setup({ guests: resources }, live);
    const p = Plan.parse((await s.plan("guest.update", { vmids: [610, 611], scope: "os" })).json());
    expect(p.confirm).toBe("update 2 containers");
    expect(p.steps.map((x) => x.request)).toEqual([
      { kind: "executor", hostId: s.pveHost.hostId, spec: { kind: "guest.update", vmid: 610, scope: "os" } },
      { kind: "executor", hostId: s.pveHost.hostId, spec: { kind: "guest.update", vmid: 611, scope: "os" } },
    ]);
    expect(p.warnings.join("\n")).toMatch(/local-lvm on pve is 90% full[\s\S]*budget has no backup/);
    const r = ExecutionResult.parse((await s.execute(p.id, { confirmation: "update 2 containers" })).json());
    expect(r.status).toBe("succeeded");
    expect(s.db.select().from(executorJobs).all()).toHaveLength(2);
  });

  it("warns before retrying a container whose last update failed, until one succeeds", async () => {
    const s = await setup({ guests: resources }, live);
    const job = (id: string, vmid: number, status: string, min: number, assignedAt: Date | null = null) =>
      s.db
        .insert(executorJobs)
        .values({
          id,
          hostId: s.pveHost.hostId,
          planId: null,
          kind: "guest.update",
          spec: JSON.stringify({ kind: "guest.update", vmid, scope: "os" }),
          status,
          assignedAt,
          createdAt: new Date(Date.now() - min * 60_000),
        })
        .run();
    const warned = async (vmid: number) =>
      Plan.parse((await s.plan("guest.update", { vmids: [vmid], scope: "os" })).json()).warnings.some((w) =>
        w.includes("may be half updated"),
      );
    job("a", 610, "failed", 30);
    expect([await warned(610), await warned(611)]).toEqual([true, false]);
    job("b", 610, "succeeded", 10);
    expect(await warned(610)).toBe(false);
    job("c", 610, "cancelled", 8); // no daemon ever took it
    expect(await warned(610)).toBe(false);
    job("d", 610, "cancelled", 6, new Date());
    expect(await warned(610)).toBe(true);
  });

  it("refuses stopped containers, unmanaged nodes, apps it cannot update and an old daemon", async () => {
    const s = await setup({ guests: resources }, live);
    const refusal = async (vmid: number, scope: string) =>
      (await s.plan("guest.update", { vmids: [vmid], scope })).json();
    expect((await refusal(612, "os")).message).toMatch(/stopped/);
    expect((await refusal(710, "os")).message).toMatch(/other has no Overwatch daemon/);
    expect((await refusal(610, "app")).message).toMatch(/not installed by a community script/);
    expect((await refusal(100, "os")).statusCode).toBe(404);
    expect((await s.plan("guest.update", { vmids: [610, 610], scope: "os" })).statusCode).toBe(422);
    seedMirror(s.db, s.pveHost.hostId, [], { daemonVersion: "0.1.4" });
    expect((await refusal(610, "os")).message).toMatch(/needs daemon 0\.1\.5/);
  });
});
