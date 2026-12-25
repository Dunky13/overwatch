import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ExecutionResult, Plan, ProxmoxSnapshot } from "@overwatch/protocol";
import { resolveRefs } from "../src/actions/refs.ts";
import { auditLog, executorJobs } from "../src/db/schema.ts";
import { saveOk } from "../src/integrations/store.ts";
import { fakeFetch, fullEnv, makeApp } from "./helpers.ts";
import { jsonH, launch, setup } from "./world.ts";

describe("community-scripts launch plan", () => {
  it("allocates the lowest free N, derives identity, and orders the steps", async () => {
    const { plan } = await setup();
    const res = await plan("community-scripts.launch", launch);
    expect(res.statusCode).toBe(200);
    const p = Plan.parse(res.json());
    expect(p.confirm).toBe("budget");
    expect(p.title).toContain("CTID 605"); // 604 is a stopped CT
    expect(p.steps.map((s) => s.id)).toEqual([
      "kea-reserve",
      "kea-apply",
      "install",
      "unbound-add",
      "unbound-apply",
      "caddy-subdomain",
      "caddy-handle",
      "caddy-apply",
      "vzdump",
      "verify",
    ]);
    const install = p.steps.find((s) => s.id === "install")?.request;
    expect(install).toMatchObject({
      kind: "executor",
      spec: { ctid: 605, mac: "02:ab:cd:00:06:05", hostname: "budget" },
    });
    const sub = p.steps.find((s) => s.id === "caddy-subdomain")?.request;
    expect(sub).toMatchObject({ body: { subdomain: { accesslist: "acl-1", FromDomain: "budget.example.net" } } });
    const vz = p.steps.find((s) => s.id === "vzdump")?.request;
    expect(vz).toMatchObject({ method: "PUT", body: { vmid: "601,602,605" } });
    expect(p.reclaim).toBeNull();
  });

  it("with wildcard DNS (the default) publishes through Caddy without any Unbound record", async () => {
    const { SITE_LOCAL_DNS: _unbound, SITE_CADDY_IP: _ip, ...env } = fullEnv;
    const { plan } = await setup({}, env);
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    expect(p.steps.map((s) => s.id)).toEqual([
      "kea-reserve",
      "kea-apply",
      "install",
      "caddy-subdomain",
      "caddy-handle",
      "caddy-apply",
      "vzdump",
      "verify",
    ]);
  });

  it("leaves the accesslist empty for open exposure and skips publishing for none", async () => {
    const { plan } = await setup();
    const open = Plan.parse((await plan("community-scripts.launch", { ...launch, exposure: "open" })).json());
    expect(open.steps.find((s) => s.id === "caddy-subdomain")?.request).toMatchObject({
      body: { subdomain: { accesslist: "" } },
    });
    const none = Plan.parse((await plan("community-scripts.launch", { ...launch, exposure: "none" })).json());
    expect(none.steps.map((s) => s.id)).toEqual(["kea-reserve", "kea-apply", "install", "vzdump"]);
  });

  it("rejects non-ct apps, unknown apps and bad hostnames", async () => {
    const { plan } = await setup();
    expect((await plan("community-scripts.launch", { ...launch, app: "docker" })).statusCode).toBe(422);
    expect((await plan("community-scripts.launch", { ...launch, app: "missing" })).statusCode).toBe(404);
    expect((await plan("community-scripts.launch", { ...launch, hostname: "Bad_Name" })).statusCode).toBe(422);
  });

  it("plans a reclaim with all three records and demands a separate confirmation", async () => {
    const stale = {
      uuid: "kea-old",
      subnet: "subnet-uuid",
      ip_address: "10.100.6.4",
      hw_address: "02:AB:CD:00:06:04",
      hostname: "oldapp",
    };
    const { plan, execute, f } = await setup({
      guests: [],
      reservations: [stale],
      overrides: [{ uuid: "ovr-old", hostname: "oldapp", domain: "example.net", server: "10.100.1.1" }],
      subdomains: [{ uuid: "sub-old", FromDomain: "oldapp.example.net" }],
      handles: [{ uuid: "h-old", subdomain: "sub-old", ToDomain: "10.100.6.4", ToPort: "80" }],
    });
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    expect(p.reclaim).toMatchObject({ ctid: 604, ip: "10.100.6.4", oldHostname: "oldapp" });
    expect(p.reclaim?.records.map((r) => r.kind).toSorted()).toEqual([
      "caddy-handle",
      "caddy-subdomain",
      "kea-reservation",
      "unbound-override",
    ]);
    expect(p.steps[0]?.request).toMatchObject({ path: "/kea/dhcpv4/set_reservation/kea-old" });
    f.calls.length = 0;
    expect((await execute(p.id, { confirmation: "budget" })).statusCode).toBe(422);
    expect((await execute(p.id, { confirmation: "budget", reclaimConfirmation: "yes" })).statusCode).toBe(422);
    expect((await execute(p.id, { confirmation: "budget", reclaimConfirmation: p.reclaim?.confirm })).statusCode).toBe(
      200,
    );
  });

  it("never reclaims an address that belongs to a foreign MAC", async () => {
    const { plan } = await setup({
      guests: [],
      reservations: [
        { uuid: "x", subnet: "s", ip_address: "10.100.6.4", hw_address: "aa:bb:cc:dd:ee:ff", hostname: "printer" },
      ],
    });
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    expect(p.title).toContain("CTID 605");
    expect(p.reclaim).toBeNull();
  });
});

describe("execution", () => {
  it("dry-run performs zero network calls and enqueues nothing", async () => {
    const { plan, execute, f, db } = await setup();
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    expect(f.calls.length).toBeGreaterThan(0); // planning reads
    f.calls.length = 0;
    const res = await execute(p.id, { confirmation: "budget" });
    expect(res.statusCode).toBe(200);
    const r = ExecutionResult.parse(res.json());
    expect(r.dryRun).toBe(true);
    expect(r.status).toBe("dry-run");
    expect(r.steps.every((s) => s.status === "would-send")).toBe(true);
    expect(r.steps[0]?.response).toMatchObject({
      method: "POST",
      url: "https://opn.test/api/kea/dhcpv4/add_reservation",
    });
    expect(f.calls).toHaveLength(0);
    expect(db.select().from(executorJobs).all()).toHaveLength(0);
    const audits = db
      .select()
      .from(auditLog)
      .all()
      .filter((a) => a.kind === "execute");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.dryRun).toBe(true);
  });

  it("rejects a wrong confirmation and keeps the plan executable", async () => {
    const { plan, execute, f, app } = await setup();
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    f.calls.length = 0;
    expect((await execute(p.id, { confirmation: "Budget" })).statusCode).toBe(422);
    expect((await execute(p.id, { confirmation: "" })).statusCode).toBe(422);
    expect(f.calls).toHaveLength(0);
    const again = Plan.parse((await app.inject({ method: "GET", url: `/api/actions/plans/${p.id}` })).json());
    expect(again.status).toBe("planned");
    expect((await execute(p.id, { confirmation: "budget" })).statusCode).toBe(200);
  });

  it("live: resolves step references, waits for the executor job, writes in order", async () => {
    const { plan, execute, f, db } = await setup({}, { ...fullEnv, OVERWATCH_DRY_RUN: "false" });
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    f.calls.length = 0;
    const res = await execute(p.id, { confirmation: "budget" });
    const r = ExecutionResult.parse(res.json());
    expect(r.status).toBe("succeeded");
    expect(r.steps.map((s) => s.status)).toEqual(Array(10).fill("ok"));
    const handle = f.calls.find((c) => c.url.endsWith("/caddy/reverse_proxy/add_handle"));
    expect(JSON.parse(handle?.body ?? "{}")).toMatchObject({
      handle: { subdomain: "uuid-add_subdomain", ToDomain: "10.100.6.5", ToPort: "5006" },
    });
    const order = f.calls.map((c) => c.url.replace(/^https:\/\/[^/]+(\/api2\/json|\/api)/, ""));
    expect(order.indexOf("/kea/dhcpv4/add_reservation")).toBeLessThan(
      order.indexOf("/unbound/settings/add_host_override"),
    );
    expect(order.at(-2)).toBe("/cluster/backup/backup-1");
    expect(order.at(-1)).toBe("https://budget.example.net/"); // verification is last
    expect(db.select().from(executorJobs).get()?.status).toBe("succeeded");
  });

  it("live: stops at the first failure and skips the rest", async () => {
    const { plan, execute, f, db } = await setup(
      { failOn: "/kea/service/reconfigure" },
      { ...fullEnv, OVERWATCH_DRY_RUN: "false" },
    );
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    f.calls.length = 0;
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "budget" })).json());
    expect(r.status).toBe("failed");
    expect(r.steps.map((s) => s.status)).toEqual(["ok", "failed", ...Array(8).fill("skipped")]);
    expect(f.calls.filter((c) => c.method !== "GET")).toHaveLength(2); // the re-check reads, then two writes
    expect(db.select().from(executorJobs).all()).toHaveLength(0);
  });

  it("a plan can only be executed live once", async () => {
    const { plan, execute } = await setup(
      { failOn: "/kea/service/reconfigure" },
      { ...fullEnv, OVERWATCH_DRY_RUN: "false" },
    );
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    expect((await execute(p.id, { confirmation: "budget" })).statusCode).toBe(200);
    expect((await execute(p.id, { confirmation: "budget" })).statusCode).toBe(409);
  });
});

describe("other actions", () => {
  it("proxmox power plans the exact request and dry-run sends nothing", async () => {
    const { plan, execute, f } = await setup({
      guests: [{ type: "lxc", vmid: 610, name: "grafana", node: "pve", status: "running" }],
    });
    const p = Plan.parse((await plan("proxmox.power", { vmid: 610, op: "reboot" })).json());
    expect(p.confirm).toBe("grafana");
    expect(p.steps[0]?.request).toMatchObject({ method: "POST", path: "/nodes/pve/lxc/610/status/reboot" });
    // The web shows one confirm button instead of typing for these step ids.
    expect(p.steps.map((s) => s.id)).toEqual(["reboot"]);
    const start = Plan.parse((await plan("proxmox.power", { vmid: 610, op: "start" })).json());
    expect(start.steps.map((s) => s.id)).toEqual(["start"]);
    f.calls.length = 0;
    expect(ExecutionResult.parse((await execute(p.id, { confirmation: "grafana" })).json()).status).toBe("dry-run");
    expect(f.calls).toHaveLength(0);
  });

  it("changes exactly the backup job that was asked for and says who stays without a backup", async () => {
    const { plan } = await setup({
      guests: [
        { type: "lxc", vmid: 601, name: "in-job", node: "pve", status: "running" },
        { type: "lxc", vmid: 610, name: "grafana", node: "pve", status: "running" },
        { type: "lxc", vmid: 611, name: "left-out", node: "pve", status: "running" },
      ],
    });
    const on = Plan.parse((await plan("proxmox.backup-job", { jobId: "backup-1", enable: true })).json());
    expect(on.confirm).toBe("backup-1");
    expect(on.warnings).toEqual([
      "backup-1 is already on.",
      "2 other containers and VMs that Overwatch can see are not in backup-1: it does not back them up.",
    ]);
    const change = { method: "PUT", path: "/cluster/backup/backup-1" };
    expect(on.steps.map((x) => x.request)).toMatchObject([{ ...change, body: { enabled: 1 } }]);
    // Members the job already has are kept, and one that is already in is not added twice.
    const add = Plan.parse((await plan("proxmox.backup-job", { jobId: "backup-1", addVmids: [610, 601] })).json());
    expect(add.steps.map((x) => x.request)).toMatchObject([{ ...change, body: { vmid: "601,602,610" } }]);
    expect((await plan("proxmox.backup-job", { jobId: "backup-1", addVmids: [999] })).statusCode).toBe(404);
    const useless = { jobId: "backup-1", addVmids: [601] };
    for (const input of [{ jobId: "..", enable: true }, { jobId: "backup-1" }, useless])
      expect((await plan("proxmox.backup-job", input)).statusCode).toBe(422);
  });

  it("starts one backup to the storage its job uses, and only when it may write there", async () => {
    const guests = [
      { type: "lxc", vmid: 610, name: "grafana", node: "pve", status: "running" },
      { type: "lxc", vmid: 611, name: "in-no-job", node: "pve", status: "running" },
    ];
    const seed = (db: Parameters<typeof saveOk>[0]) => {
      const job = { id: "nightly", enabled: true, schedule: "03:00", storage: "backup-nas", nextRunAt: null };
      const data = {
        nodes: [],
        guests: [],
        nextId: 612,
        storage: [],
        tasks: [],
        backups: {
          jobs: [{ ...job, vmids: [610], ownPick: false, node: null }],
          guests: [],
          lastRuns: [],
          historySince: "2026-12-01T00:00:00Z",
          errors: [],
        },
      };
      saveOk(db, { id: "proxmox", data: ProxmoxSnapshot.parse(data) }, new Date());
    };
    const may = await setup({ guests, permissions: { "Datastore.AllocateSpace": 0 } }); // 0: not for what is below it
    seed(may.db);
    const p = Plan.parse((await may.plan("proxmox.backup-now", { vmid: 610 })).json());
    expect(p.steps.map((x) => x.request)).toMatchObject([
      { method: "POST", path: "/nodes/pve/vzdump", body: { vmid: "610", storage: "backup-nas", remove: 0 } },
    ]);
    // Without a job or an earlier backup there is no storage to send it to.
    expect((await may.plan("proxmox.backup-now", { vmid: 611 })).statusCode).toBe(422);
    expect((await may.plan("proxmox.backup-now", { vmid: 999 })).statusCode).toBe(404);
    const busy = await setup({ guests, backingUp: [{ upid: "UPID:1", id: "610", starttime: 1 }] });
    seed(busy.db);
    expect((await busy.plan("proxmox.backup-now", { vmid: 610 })).statusCode).toBe(409);
    const mayNot = await setup({ guests, permissions: { "Datastore.Audit": 1 } });
    seed(mayNot.db);
    const refused = await mayNot.plan("proxmox.backup-now", { vmid: 610 });
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toContain("PVEDatastoreUser on /storage/backup-nas");
  });

  it("keeps members that joined the backup job while a container was being installed", async () => {
    let members = "601,602";
    const { plan, execute, f, setTick, db } = await setup(
      { backupMembers: () => members },
      { ...fullEnv, OVERWATCH_DRY_RUN: "false" },
    );
    // Someone adds 610 while the install runs.
    setTick(() => {
      members = "601,602,610";
      db.update(executorJobs).set({ status: "succeeded", exitCode: 0, logTail: "ok", finishedAt: new Date() }).run();
    });
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "budget" })).json());
    expect(r.status).toBe("succeeded");
    // The record shows the list that was really sent.
    expect(r.steps.find((x) => x.stepId === "vzdump")?.response).toMatchObject({ sent: { vmid: "601,602,610,605" } });
    const put = f.calls.find((c) => c.method === "PUT" && c.url.endsWith("/cluster/backup/backup-1"));
    expect(JSON.parse(put?.body ?? "{}")).toEqual({ vmid: "601,602,610,605" });
  });

  it("does not turn a job that now takes everything back into a list", async () => {
    let members: string | undefined = "601,602";
    const { plan, execute, f, setTick, db } = await setup(
      { backupMembers: () => members },
      { ...fullEnv, OVERWATCH_DRY_RUN: "false" },
    );
    setTick(() => {
      members = undefined;
      db.update(executorJobs).set({ status: "succeeded", exitCode: 0, logTail: "ok", finishedAt: new Date() }).run();
    });
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "budget" })).json());
    expect(r.steps.find((x) => x.stepId === "vzdump")).toMatchObject({ status: "failed" });
    expect(f.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("tailscale remove looks the device up and requires its hostname", async () => {
    const f = fakeFetch((c) => {
      if (c.url.endsWith("/oauth/token")) return { body: { access_token: "t", expires_in: 3600 } };
      if (c.url.endsWith("/api/v2/device/d1"))
        return { body: { id: "d1", hostname: "old-phone", name: "old-phone.ts.net" } };
      return undefined;
    });
    const { app } = await makeApp({ env: fullEnv, fetch: f.fn });
    const res = await app.inject({
      method: "POST",
      url: "/api/actions/tailscale.device/plan",
      headers: jsonH,
      payload: { input: { op: "remove", deviceId: "d1" } },
    });
    const p = Plan.parse(res.json());
    expect(p.confirm).toBe("old-phone");
    expect(p.steps[0]?.request).toMatchObject({ method: "DELETE", path: "/api/v2/device/d1" });
  });

  it("k8s plan is the server-side dry run (dryRun=All) and the real step carries no dryRun", async () => {
    const f = fakeFetch((c) =>
      c.method === "POST" ? { body: { kind: "Deployment", metadata: { name: "demo" } } } : undefined,
    );
    const { app } = await makeApp({ env: fullEnv, fetch: f.fn });
    const res = await app.inject({
      method: "POST",
      url: "/api/actions/k8s.spin-up/plan",
      headers: jsonH,
      payload: { input: { name: "demo", image: "nginx:1.27", pool: "floor" } },
    });
    const p = Plan.parse(res.json());
    expect(p.steps.map((s) => s.id)).toEqual(["create-deployment", "create-service"]);
    expect(f.calls.every((c) => c.url.includes("dryRun=All"))).toBe(true);
    expect(JSON.stringify(p.steps[0]?.request)).not.toContain("dryRun");
    expect(p.steps[0]?.request).toMatchObject({
      body: { spec: { template: { spec: { nodeSelector: { "overwatch.example.net/pool": "floor" } } } } },
    });
    expect(p.steps[0]?.preview).toBeDefined();
    const bad = await app.inject({
      method: "POST",
      url: "/api/actions/k8s.spin-up/plan",
      headers: jsonH,
      payload: { input: { name: "x", image: "bad image; rm -rf /" } },
    });
    expect(bad.statusCode).toBe(422);
  });

  it("unconfigured integrations make actions unavailable instead of crashing", async () => {
    const { app } = await makeApp();
    const list = z
      .object({ actions: z.array(z.object({ id: z.string(), available: z.boolean() })) })
      .parse((await app.inject({ method: "GET", url: "/api/actions" })).json());
    expect(list.actions.every((a) => !a.available)).toBe(true);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/actions/proxmox.power/plan",
          headers: jsonH,
          payload: { input: { vmid: 100, op: "start" } },
        })
      ).statusCode,
    ).toBe(409);
    const ints = (await app.inject({ method: "GET", url: "/api/integrations" })).json().integrations;
    expect(ints.find((i: { id: string }) => i.id === "proxmox").status).toBe("not-configured");
  });
});

describe("step references", () => {
  it("replaces $ref strings and fails loudly when unresolved", () => {
    const responses = new Map([["a", { uuid: "u1" }]]);
    expect(resolveRefs({ x: ["$ref:a.uuid", "plain"] }, responses)).toEqual({ x: ["u1", "plain"] });
    expect(() => resolveRefs("$ref:b.uuid", responses)).toThrow(/unresolved/);
  });
});
