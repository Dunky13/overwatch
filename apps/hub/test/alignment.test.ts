import { describe, expect, it } from "vitest";
import { ExecutionResult, HomelabView, Plan } from "@overwatch/protocol";
import { withNetwork } from "../src/actions/align.ts";
import { computeAlignment, type Records } from "../src/alignment.ts";
import { actionContext } from "../src/app.ts";
import { recoverInterrupted } from "../src/actions/engine.ts";
import { heldRoutes } from "../src/db/schema.ts";
import { caddyRoutes } from "../src/integrations/opnsense/index.ts";
import { createRouteFollower } from "../src/routeFollow.ts";
import { fakeFetch, fullEnv, makeApp } from "./helpers.ts";
import { jsonH } from "./world.ts";

const lanes = [{ node: "pve", vlan: 6, bridge: "vmbr2" }];
const mac = (n: number) => `02:ab:cd:00:06:${String(n).padStart(2, "0")}`;
const guest = (vmid: number, name: string, status = "running", config: object = {}): Records["guests"][number] => ({
  vmid,
  type: "lxc",
  name,
  node: "pve",
  status,
  template: false,
  cpu: 0,
  maxcpu: 1,
  mem: 0,
  maxmem: 1,
  disk: 0,
  maxdisk: 1,
  netin: 0,
  netout: 0,
  uptime: 1,
  tags: [],
  config: { unprivileged: true, onboot: true, bridge: "vmbr2", vlan: 6, mac: mac(vmid % 100), ip: null, ...config },
});
const lease = (n: number, hostname: string, over: object = {}) => ({
  uuid: `res-${n}`,
  ip: `10.100.6.${n}`,
  mac: mac(n),
  hostname,
  description: null,
  ...over,
});
const route = (uuid: string, fqdn: string, host: string, over: object = {}) => ({
  uuid,
  subdomain: `sub-${uuid}`,
  fqdn,
  hosts: [host],
  port: "80",
  on: true,
  siteOn: true,
  live: true,
  ...over,
});
const compute = (r: Partial<Records>, own: string[] = []) =>
  computeAlignment(
    { guests: [], keaReservations: [], keaLeases: [], caddy: { routes: [], unrouted: [] }, ...r },
    lanes,
    new Set(own),
  );
const fixesOf = (v: ReturnType<typeof compute>) => [
  ...v.guests.flatMap((g) => g.problems.map((p) => p.fix)),
  ...v.leftovers.map((l) => l.problem.fix),
];

describe("computeAlignment", () => {
  it("has nothing to say about a container whose reservation and route match", () => {
    const v = compute({
      guests: [guest(610, "Git")],
      keaReservations: [lease(10, "git")],
      caddy: { routes: [route("a", "code.x.io", "10.100.6.10")], unrouted: [] },
    });
    expect(fixesOf(v)).toEqual([]);
    expect(v.guests[0]).toMatchObject({ ip: "10.100.6.10", routes: [{ fqdn: "code.x.io", live: true }] });
  });

  it("names what is wrong with a container", () => {
    const v = compute({
      guests: [guest(610, "new-name", "stopped"), guest(611, "vlan", "stopped", { vlan: 5 }), guest(612, "unreserved")],
      keaReservations: [lease(10, "old-name"), lease(11, "vlan")],
      caddy: { routes: [route("a", "a.x.io", "10.100.6.10")], unrouted: [] },
    });
    expect(fixesOf(v)).toEqual([
      { kind: "rename-reservation", uuid: "res-10" },
      { kind: "route-off", uuid: "a" },
      { kind: "set-network", vmid: 611 },
      { kind: "add-reservation", vmid: 612 },
    ]);
  });

  it("leaves a route alone that is off, balances over another machine, or carries Overwatch or its login", () => {
    const v = compute(
      {
        guests: [guest(610, "auth", "stopped")],
        keaReservations: [lease(10, "auth")],
        caddy: {
          routes: [
            route("off", "a.x.io", "10.100.6.10", { on: false, live: false }),
            route("two", "b.x.io", "10.100.6.10", { hosts: ["10.100.6.10", "10.0.0.9"] }),
            route("own", "auth.x.io", "10.100.6.10"),
          ],
          unrouted: [],
        },
      },
      ["auth.x.io"],
    );
    expect(fixesOf(v)).toEqual([null]);
  });

  it("finds records without a container, and only says so when nothing else uses them", () => {
    const vm = { ...guest(620, "vm"), type: "qemu" as const, config: undefined };
    const v = compute({
      guests: [guest(610, "app"), vm],
      keaReservations: [
        lease(8, "gone"),
        lease(9, "active"),
        lease(20, "vm"),
        lease(30, "phone", { mac: "aa:bb:cc:00:00:01" }),
      ],
      keaLeases: [{ ip: "10.100.6.9", mac: mac(9), hostname: null, state: null }],
      caddy: {
        routes: [
          route("dead", "dead.x.io", "10.100.6.8"),
          route("low", "low.x.io", "10.100.6.3"),
          route("seen", "seen.x.io", "10.100.6.9"),
          route("vm", "vm.x.io", "10.100.6.20"),
          route("other", "cluster.x.io", "10.100.50.240"),
          route("name", "name.x.io", "app.local"),
        ],
        unrouted: [{ uuid: "s1", fqdn: "empty.x.io" }],
      },
    });
    expect(v.leftovers.map((l) => [l.name, l.problem.fix?.kind ?? null, l.problem.effect])).toEqual([
      ["dead.x.io", "delete-route", "delete"],
      ["low.x.io", "delete-route", "delete"],
      ["empty.x.io", "delete-hostname", "delete"],
      ["gone", "delete-reservation", "delete"],
      ["active", null, "delete"],
    ]);
    expect(v.leftovers[1]?.problem.detail).toContain("Check that it is not a device");
  });

  it("offers no route for removal that a device or an unreadable container may use", () => {
    const caddy = { routes: [route("db", "db.x.io", "10.100.6.77")], unrouted: [] };
    const off = { ...guest(620, "nas", "stopped"), type: "qemu" as const, config: undefined };
    expect(compute({ guests: [{ ...guest(612, "db", "unknown"), config: undefined }], caddy }).leftovers).toEqual([]);
    const reserved = [lease(77, "nas", { mac: "bc:24:11:00:00:02" })];
    expect(compute({ guests: [off], keaReservations: reserved, caddy }).leftovers).toEqual([]);
    expect(compute({ guests: [off], keaReservations: [lease(77, "nas")], caddy }).leftovers).toEqual([]);
    const template = { ...guest(610, "tpl", "stopped"), template: true, config: undefined };
    expect(compute({ guests: [template], keaReservations: [lease(10, "tpl")] }).leftovers).toEqual([]);
    expect(compute({ caddy }).notChecked.join()).toContain("ARP");
  });

  it("only corrects a network when the address it leads to is reserved", () => {
    const foreign = { mac: "bc:24:11:00:00:01" };
    const taken = compute({
      guests: [guest(610, "app", "running", foreign)],
      keaReservations: [lease(10, "app", foreign)],
    });
    expect(fixesOf(taken)).toEqual([null]);
    expect(taken.guests[0]?.problems[0]?.detail).toContain("or it loses its address");
    const fixed = compute({ guests: [guest(610, "app", "running", { ip: "10.100.6.77", vlan: 5 })] });
    expect(fixed.guests[0]?.problems.map((p) => [p.title, p.fix])).toEqual([
      ["Network differs from its ID", null],
      ["Fixed on another address", null],
    ]);
  });

  it("does not rename a reservation after a container whose name Proxmox left out", () => {
    expect(fixesOf(compute({ guests: [guest(610, "lxc-610")], keaReservations: [lease(10, "app")] }))).toEqual([]);
  });

  it("recognises its own hostname in a wildcard and in capitals", () => {
    const rec = { guests: [guest(610, "auth", "stopped")], keaReservations: [lease(10, "auth")] };
    for (const [name, mine] of [
      ["*.x.io", true],
      ["Auth.x.io", true],
      ["*.y.io", false],
    ] as const) {
      const v = compute({ ...rec, caddy: { routes: [route("w", name, "10.100.6.10")], unrouted: [] } }, ["auth.x.io"]);
      expect(v.guests[0]?.problems[0]?.fix === null).toBe(mine);
    }
  });

  it("offers no reservation for removal while a container's settings are unknown", () => {
    const v = compute({ guests: [{ ...guest(210, "x"), config: undefined }], keaReservations: [lease(8, "gone")] });
    expect(v.leftovers).toEqual([]);
    expect(v.notChecked[0]).toContain("x could not be read");
  });
});

it("reads handlers with their hostname and switches", () => {
  const { routes, unrouted } = caddyRoutes({
    domains: [{ uuid: "d", FromDomain: "*.x.io", enabled: "1" }],
    subdomains: [
      { uuid: "s", FromDomain: "a.x.io", reverse: "d", enabled: "0" },
      { uuid: "empty", FromDomain: "e.x.io", reverse: "d" },
    ],
    handles: [
      { uuid: "h1", reverse: "d", subdomain: "s", ToDomain: "10.100.6.8", ToPort: "80", enabled: "1" },
      { uuid: "h2", reverse: "d", subdomain: "", ToDomain: "10.0.0.1,10.0.0.2", enabled: "0" },
    ],
  });
  expect(routes).toEqual([
    {
      uuid: "h1",
      subdomain: "s",
      fqdn: "a.x.io",
      hosts: ["10.100.6.8"],
      port: "80",
      on: true,
      siteOn: false,
      live: false,
    },
    {
      uuid: "h2",
      subdomain: null,
      fqdn: "*.x.io",
      hosts: ["10.0.0.1", "10.0.0.2"],
      port: null,
      on: false,
      siteOn: true,
      live: false,
    },
  ]);
  expect(unrouted).toEqual([{ uuid: "empty", fqdn: "e.x.io" }]);
});

it("changes only MAC and VLAN of a container's network", () => {
  expect(withNetwork("name=eth0,bridge=vmbr2,hwaddr=AA:BB,ip=dhcp,tag=5,type=veth", mac(10), 6)).toBe(
    `name=eth0,bridge=vmbr2,ip=dhcp,type=veth,hwaddr=${mac(10)},tag=6`,
  );
});

// ---------- against a small Proxmox and OPNsense that remember what was written ----------

type Ct = { vmid: number; name?: string; status: string; vlan?: number; mac?: string; ip?: string; node?: string };
async function lab(cts: Ct[], opts: { env?: Record<string, string>; fail?: string } = {}) {
  const state = {
    cts,
    nodeStatus: "online",
    fail: opts.fail,
    down: false,
    unreadable: 0,
    now: Date.parse("2026-12-24T12:00:00Z"),
    reservations: new Map([
      [10, { uuid: "res-10", ip_address: "10.100.6.10", hw_address: mac(10), hostname: "app" }],
      [8, { uuid: "res-8", ip_address: "10.100.6.8", hw_address: mac(8), hostname: "gone" }],
    ]),
    subdomains: [
      { uuid: "s-app", FromDomain: "app.example.net", reverse: "d", enabled: "1" },
      { uuid: "s-gone", FromDomain: "gone.example.net", reverse: "d", enabled: "1" },
      { uuid: "s-login", FromDomain: "auth.example.net", reverse: "d", enabled: "1" },
    ],
    handles: [
      { uuid: "h-app", subdomain: "s-app", reverse: "d", ToDomain: "10.100.6.10", ToPort: "80", enabled: "1" },
      { uuid: "h-gone", subdomain: "s-gone", reverse: "d", ToDomain: "10.100.6.8", ToPort: "80", enabled: "1" },
    ],
  };
  const f = fakeFetch(({ method, url }) => {
    const path = new URL(url).pathname.replace(/^\/api(2\/json)?/, "");
    const id = path.split("/").at(-1) ?? "";
    if (state.down && url.includes("pve")) return { status: 500, body: "down" };
    if (method !== "GET") {
      if (state.fail && path.includes(state.fail)) return { body: { result: "failed" } };
      const toggle = /toggle_handle\/([^/]+)\/([01])$/.exec(path);
      if (toggle) {
        const h = state.handles.find((x) => x.uuid === toggle[1]);
        if (h) h.enabled = toggle[2] ?? "";
      }
      if (path.includes("del_handle")) state.handles = state.handles.filter((h) => h.uuid !== id);
      return { body: { result: "saved", status: "ok" } };
    }
    if (path === "/nodes")
      return { body: { data: [{ node: "pve", status: state.nodeStatus, cpu: 0, maxcpu: 1, mem: 0, maxmem: 1 }] } };
    if (path === "/cluster/resources")
      return { body: { data: state.cts.map((c) => ({ type: "lxc", node: "pve", ...c })) } };
    const conf = /\/lxc\/(\d+)\/config$/.exec(path);
    if (conf) {
      const n = Number(conf[1]);
      if (n === state.unreadable) return { status: 595, body: "no route to host" };
      const c = state.cts.find((x) => x.vmid === n);
      return {
        body: {
          data: {
            unprivileged: 1,
            onboot: 1,
            net0: `name=eth0,hwaddr=${c?.mac ?? mac(n % 100)},ip=${c?.ip ?? "dhcp"},tag=${c?.vlan ?? 6}`,
          },
        },
      };
    }
    if (path === "/cluster/nextid") return { body: { data: "700" } };
    if (path.startsWith("/cluster") || path.startsWith("/nodes")) return { body: { data: [] } };
    if (path.endsWith("search_reservation")) return { body: { rows: [...state.reservations.values()] } };
    if (path.endsWith("search_subnet")) return { body: { rows: [{ uuid: "subnet-6", subnet: "10.100.6.0/24" }] } };
    if (path.endsWith("search_reverse_proxy")) return { body: { rows: [{ uuid: "d", FromDomain: "*.example.net" }] } };
    if (path.endsWith("search_subdomain")) return { body: { rows: state.subdomains } };
    if (path.endsWith("search_handle")) return { body: { rows: state.handles } };
    if (path.endsWith("get_arp")) return { body: [] };
    if (path.endsWith("gateway/status")) return { body: { items: [] } };
    if (path.endsWith("get_interface_statistics")) return { body: { statistics: {} } };
    if (path.endsWith("system_information")) return { body: {} };
    return { body: { rows: [] } };
  });
  const ctx = await makeApp({
    env: { ...fullEnv, OVERWATCH_DRY_RUN: "false", ...opts.env },
    fetch: f.fn,
    now: () => new Date(state.now),
  });
  const poll = async () => {
    for (const r of ctx.runtimes) if (r.id === "proxmox" || r.id === "opnsense") await r.poll();
  };
  const start = () =>
    createRouteFollower({ db: ctx.db, ctx: actionContext(ctx.deps), bus: ctx.deps.bus, log: () => {} });
  let follower = start();
  return {
    ...ctx,
    state,
    writes: () => f.calls.filter((c) => c.method !== "GET").map((c) => new URL(c.url).pathname),
    restart: () => {
      recoverInterrupted(ctx.db, new Date(state.now));
      follower = start();
    },
    view: async () =>
      HomelabView.parse((await ctx.app.inject({ method: "GET", url: "/api/homelab" })).json()).alignment,
    poll,
    // Time passes without a new reading.
    unread: async (minutes: number) => {
      state.now += minutes * 60_000;
      await follower.run();
    },
    // Time passes, both are read again, and the follower looks.
    after: async (minutes: number) => {
      state.now += minutes * 60_000;
      await poll();
      await follower.run();
      state.now += 1000;
    },
    plan: (id: string, input: object) =>
      ctx.app.inject({ method: "POST", url: `/api/actions/${id}/plan`, headers: jsonH, payload: { input } }),
    execute: (p: Plan) =>
      ctx.app.inject({
        method: "POST",
        url: `/api/actions/plans/${p.id}/execute`,
        headers: jsonH,
        payload: { confirmation: p.confirm },
      }),
    on: () => state.handles.find((h) => h.uuid === "h-app")?.enabled === "1",
  };
}
const app = (status: string): Ct => ({ vmid: 610, name: "app", status });

describe("homelab.align", () => {
  it("runs several fixes from one confirmation and applies each service once", async () => {
    const l = await lab([{ vmid: 610, name: "renamed", status: "running", vlan: 5 }]);
    const res = await l.plan("homelab.align", {
      fixes: [
        { kind: "rename-reservation", uuid: "res-10" },
        { kind: "delete-reservation", uuid: "res-8" },
        { kind: "delete-route", uuid: "h-gone" },
        { kind: "set-network", vmid: 610 },
      ],
    });
    const plan = Plan.parse(res.json());
    expect(plan.confirm).toBe("delete 2");
    expect(ExecutionResult.parse((await l.execute(plan)).json()).status).toBe("succeeded");
    expect(l.writes()).toEqual([
      "/api/kea/dhcpv4/set_reservation/res-10",
      "/api/kea/dhcpv4/del_reservation/res-8",
      "/api/kea/service/reconfigure",
      "/api/caddy/reverse_proxy/del_handle/h-gone",
      "/api/caddy/reverse_proxy/del_subdomain/s-gone",
      "/api/caddy/service/reconfigure",
      "/api2/json/nodes/pve/lxc/610/config",
      "/api2/json/nodes/pve/lxc/610/status/reboot",
    ]);
  });

  it("keeps a hostname that another route still uses, and reserves the address of a container without one", async () => {
    const l = await lab([app("running"), { vmid: 611, name: "fresh", status: "running" }]);
    l.state.handles.push({
      uuid: "h-2",
      subdomain: "s-gone",
      reverse: "d",
      ToDomain: "10.0.0.9",
      ToPort: "80",
      enabled: "1",
    });
    const plan = Plan.parse(
      (
        await l.plan("homelab.align", {
          fixes: [
            { kind: "delete-route", uuid: "h-gone" },
            { kind: "add-reservation", vmid: 611 },
          ],
        })
      ).json(),
    );
    expect(plan.steps.map((s) => s.id)).toEqual([
      "add-reservation-611",
      "kea-apply",
      "delete-route-h-gone",
      "caddy-apply",
    ]);
    expect(plan.steps[0]?.request).toMatchObject({
      body: { reservation: { subnet: "subnet-6", ip_address: "10.100.6.11", hw_address: mac(11), hostname: "fresh" } },
    });
  });

  it("refuses what the live records do not call for", async () => {
    const l = await lab([app("running")]);
    for (const fix of [
      { kind: "delete-reservation", uuid: "res-10" },
      { kind: "delete-route", uuid: "h-app" },
      { kind: "rename-reservation", uuid: "res-10" },
      { kind: "delete-hostname", uuid: "s-app" },
      { kind: "set-network", vmid: 610 },
      { kind: "route-off", uuid: "nope" },
    ])
      expect((await l.plan("homelab.align", { fixes: [fix] })).statusCode).toBe(409);
    expect((await l.plan("homelab.align", { fixes: [{ kind: "route-off", uuid: "../x" }] })).statusCode).toBe(422);
  });

  it("never switches off Overwatch itself", async () => {
    const l = await lab([app("running")], { env: { PUBLIC_URL: "https://app.example.net" } });
    const res = await l.plan("homelab.align", { fixes: [{ kind: "route-off", uuid: "h-app" }] });
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain("lock you out");
  });
});

describe("routes follow containers", () => {
  it("switches off after fifteen minutes and on again when the container runs", async () => {
    const l = await lab([app("stopped")]);
    await l.after(0);
    await l.after(14);
    expect(l.on()).toBe(true);
    await l.after(2);
    expect(l.on()).toBe(false);
    expect(l.writes().at(-1)).toBe("/api/caddy/service/reconfigure");
    await l.after(1);
    const view = await l.view();
    expect(view.guests[0]).toMatchObject({ problems: [], routes: [{ live: false, held: true }] });
    l.state.cts = [app("running")];
    await l.after(1);
    expect(l.on()).toBe(true);
    expect(l.db.select().from(heldRoutes).all()).toEqual([]);
  });

  it("does not wait when Overwatch stopped it, and says so beforehand", async () => {
    const l = await lab([app("running")]);
    await l.after(0);
    const plan = Plan.parse((await l.plan("proxmox.power", { vmid: 610, op: "shutdown" })).json());
    expect(plan.warnings.join()).toContain("switches off app.example.net");
    await l.execute(plan);
    l.state.cts = [app("stopped")];
    await l.after(1);
    expect(l.on()).toBe(false);
  });

  it("does nothing while the node is offline, the last reading is old, or in dry-run", async () => {
    const offline = await lab([app("stopped")]);
    offline.state.nodeStatus = "offline";
    await offline.after(0);
    await offline.after(20);
    expect(offline.writes()).toEqual([]);

    const stale = await lab([app("stopped")]);
    await stale.after(0);
    await stale.unread(20);
    expect(stale.writes()).toEqual([]);

    const dry = await lab([app("stopped")], { env: { OVERWATCH_DRY_RUN: "true" } });
    await dry.after(0);
    await dry.after(20);
    expect(dry.writes()).toEqual([]);
  });

  it("does not give the route to another container that takes the ID", async () => {
    const l = await lab([app("stopped")]);
    await l.after(0);
    await l.after(16);
    expect(l.on()).toBe(false);
    l.state.cts = [];
    await l.after(1);
    l.state.cts = [{ vmid: 610, name: "other", status: "running" }];
    await l.after(1);
    await l.after(1);
    expect(l.on()).toBe(false);
  });

  it("respects a route switched on by hand while the container is stopped", async () => {
    const l = await lab([app("stopped")]);
    await l.after(0);
    await l.after(16);
    const h = l.state.handles.find((x) => x.uuid === "h-app");
    if (h) h.enabled = "1";
    await l.after(1);
    await l.after(20);
    expect(l.on()).toBe(true);
  });

  it("applies again when saving worked and applying did not", async () => {
    const l = await lab([app("stopped")], { fail: "caddy/service/reconfigure" });
    await l.after(0);
    await l.after(16);
    const tries = l.writes().length;
    await l.after(1); // waits before it tries again
    expect(l.writes()).toHaveLength(tries);
    l.state.fail = undefined;
    await l.after(15);
    expect(l.writes().slice(tries)).toContain("/api/caddy/service/reconfigure");
    const done = l.writes().length;
    await l.after(20);
    expect(l.writes()).toHaveLength(done);
  });

  it("leaves the route of an address that another container answers on", async () => {
    for (const other of [{ ip: "10.100.6.10/24" }, { mac: mac(10) }]) {
      const l = await lab([app("stopped"), { vmid: 612, name: "app-new", status: "running", ...other }]);
      await l.after(0);
      await l.after(16);
      expect(l.on()).toBe(true);
    }
  });

  it("does not give the route to a container that replaced it between two readings", async () => {
    const l = await lab([app("stopped")]);
    await l.after(0);
    await l.after(16);
    l.state.cts = [{ vmid: 610, name: "other", status: "running" }];
    await l.after(1);
    await l.after(1);
    expect(l.on()).toBe(false);
    expect(l.db.select().from(heldRoutes).all()).toEqual([]);
  });

  it("looks again before it acts", async () => {
    const started = await lab([app("stopped")]);
    await started.after(0);
    started.state.now += 16 * 60_000;
    await started.poll();
    started.state.cts = [app("running")];
    await started.unread(0.5);
    expect(started.writes()).toEqual([]);

    // Switched off by the owner since the last reading: not ours to switch on later.
    const byHand = await lab([app("stopped")]);
    await byHand.after(0);
    byHand.state.now += 16 * 60_000;
    await byHand.poll();
    for (const h of byHand.state.handles) h.enabled = "0";
    await byHand.unread(0.5);
    byHand.state.cts = [app("running")];
    await byHand.after(2);
    await byHand.after(1);
    expect(byHand.on()).toBe(false);
  });

  it("does not count time in which Proxmox could not be read", async () => {
    const l = await lab([app("stopped")]);
    await l.after(0);
    l.state.down = true;
    for (let i = 0; i < 20; i++) await l.after(1);
    l.state.down = false;
    await l.after(0);
    expect(l.on()).toBe(true);
  });

  it("picks up after a hub restart halfway, whether the switch happened or not", async () => {
    for (const switched of [true, false]) {
      const l = await lab([app("stopped")]);
      await l.after(0);
      l.db.insert(heldRoutes).values({ uuid: "h-app", vmid: 610, name: "app", state: "switching" }).run();
      if (switched) for (const h of l.state.handles) h.enabled = "0";
      l.restart();
      await l.after(1);
      await l.after(1);
      await l.after(16);
      await l.after(1);
      expect(l.on()).toBe(false);
      l.state.cts = [app("running")];
      await l.after(1);
      await l.after(1);
      expect(l.on()).toBe(true);
    }
  });

  it("still applies a saved switch after a restart, also when DHCP cannot be applied", async () => {
    const l = await lab([app("stopped")], { fail: "caddy/service/reconfigure" });
    await l.after(0);
    await l.after(16);
    expect((await l.view()).unapplied).toMatchObject([{ service: "caddy" }]);
    l.state.fail = "kea/service/reconfigure";
    l.restart();
    const before = l.writes().length;
    await l.after(1);
    expect(l.writes().slice(before)).toEqual(["/api/caddy/service/reconfigure"]);
    expect((await l.view()).unapplied).toEqual([]);
  });

  it("never touches its own hostname or that of its login", async () => {
    const l = await lab([app("stopped")], { env: { PUBLIC_URL: "https://app.example.net" } });
    await l.after(0);
    await l.after(30);
    expect(l.writes()).toEqual([]);
  });

  it("does not offer the switch on the page, where it would stay off for good", async () => {
    const l = await lab([app("stopped")]);
    await l.after(0);
    const [p] = (await l.view()).guests[0]?.problems ?? [];
    expect(p).toMatchObject({ fix: null, detail: expect.stringContaining("Overwatch switches it off") });
  });

  it("keeps a route while a container that may have its address cannot be read", async () => {
    const l = await lab([
      app("stopped"),
      { vmid: 612, name: "app-new", status: "running", ip: "10.100.6.10/24", node: "pve2" },
    ]);
    await l.after(0);
    await l.after(16);
    l.state.unreadable = 612;
    await l.after(1);
    await l.after(16);
    expect(l.on()).toBe(true);
  });

  it("does not switch on what the owner switched off after taking the route over", async () => {
    const l = await lab([app("stopped")]);
    const set = (enabled: string) => {
      for (const h of l.state.handles) if (h.uuid === "h-app") h.enabled = enabled;
    };
    await l.after(0);
    await l.after(16);
    set("1");
    await l.after(1);
    set("0");
    await l.after(1);
    l.state.cts = [app("running")];
    await l.after(1);
    await l.after(1);
    expect(l.on()).toBe(false);
  });

  it("does not claim a switch that failed", async () => {
    const l = await lab([app("stopped")], { fail: "toggle_handle" });
    await l.after(0);
    await l.after(16);
    expect(l.db.select().from(heldRoutes).all()).toEqual([]);
    for (const h of l.state.handles) h.enabled = "0";
    l.state.cts = [app("running")];
    l.state.fail = undefined;
    await l.after(16);
    await l.after(1);
    expect(l.on()).toBe(false);
  });

  it("applies after a switch that was saved without an answer, however long applying fails", async () => {
    const l = await lab([app("stopped")], { fail: "toggle_handle" });
    await l.after(0);
    await l.after(16);
    for (const h of l.state.handles) h.enabled = "0"; // it had gone through
    l.state.fail = "caddy/service/reconfigure";
    for (let i = 0; i < 60; i++) await l.after(16);
    expect((await l.view()).unapplied).toMatchObject([{ service: "caddy" }]);
    l.state.fail = undefined;
    await l.after(16);
    expect((await l.view()).unapplied).toEqual([]);
  });

  it("applies what was saved while another route keeps failing", async () => {
    const l = await lab([app("stopped"), { vmid: 608, name: "gone", status: "stopped" }], {
      fail: "toggle_handle/h-gone",
    });
    await l.after(0);
    await l.after(16);
    expect(l.on()).toBe(false);
    expect(l.writes()).not.toContain("/api/caddy/service/reconfigure");
    await l.after(16);
    expect(l.writes()).toContain("/api/caddy/service/reconfigure");
  });

  it("goes by when a plan ran, not when it was made", async () => {
    const l = await lab([app("stopped")]);
    await l.after(0);
    const res = await l.plan("homelab.align", { fixes: [{ kind: "delete-route", uuid: "h-gone" }] });
    await l.after(16); // the follower plans and applies its own meanwhile
    l.state.fail = "caddy/service/reconfigure";
    await l.execute(Plan.parse(res.json()));
    expect((await l.view()).unapplied).toMatchObject([{ service: "caddy" }]);
  });

  it("leaves a route the owner switched on after a restart halfway", async () => {
    const l = await lab([app("stopped")]);
    const set = (enabled: string) => {
      for (const h of l.state.handles) if (h.uuid === "h-app") h.enabled = enabled;
    };
    l.db.insert(heldRoutes).values({ uuid: "h-app", vmid: 610, name: "app", state: "switching" }).run();
    set("0");
    await l.after(1);
    set("1");
    await l.after(1);
    await l.after(16);
    await l.after(16);
    expect(l.on()).toBe(true);
  });
});
