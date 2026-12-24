import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ExecutionResult, Overview, PiUpdateList, Plan } from "@overwatch/protocol";
import type { AppDeps } from "../src/app.ts";
import { executorJobs, hosts, integrationSnapshots } from "../src/db/schema.ts";
import { cancelPending } from "../src/jobs.ts";
import { enrolHost } from "../src/integrations/daemons/hosts.ts";
import { fullEnv, makeApp, pveInfo, seedSection } from "./helpers.ts";
import { jsonH } from "./world.ts";

const live = { ...fullEnv, OVERWATCH_DRY_RUN: "false" };
const MIN = 60_000;

const node = (name: string, controlPlane: boolean, on: boolean) => ({
  name,
  ready: on,
  cordoned: !on,
  controlPlane,
  kubeletVersion: "v1.37.4+k3s1",
  osImage: "Debian",
  kernelVersion: "6.18",
  internalIp: null,
  labels: {},
  podCount: 0,
  cpuAllocatable: 4,
  memAllocatableBytes: 8e9,
  cpuUsage: null,
  memUsageBytes: null,
});

/** vega runs the cluster, lyra is on, perseus is off. */
async function cluster(overrides: Partial<AppDeps> = {}) {
  const s = await makeApp({ env: live, overrides, ...(overrides.now ? { now: overrides.now } : {}) });
  const pi = (name: string, on: boolean, info: object = {}) => {
    const h = enrolHost(s.db, { name, roles: ["pi", "k3s"], executor: false }, new Date());
    seedSection(s.db, h.hostId, "host", {
      ...pveInfo,
      hostname: name,
      roles: ["pi", "k3s"],
      daemonVersion: "0.1.7",
      collectors: ["system", "osUpdates"],
      ...info,
    });
    seedSection(s.db, h.hostId, "osUpdates", {
      ok: true,
      checkedAt: new Date().toISOString(),
      pending: 42,
      security: 12,
      removes: ["libcamera0.7"],
      refreshError: null,
    });
    s.db
      .update(hosts)
      .set({ lastSeenAt: new Date(Date.now() - (on ? 0 : 600 * MIN)) })
      .where(eq(hosts.id, h.hostId))
      .run();
    return h;
  };
  const [vega, lyra, perseus] = [pi("vega", true), pi("lyra", true), pi("perseus", false, { daemonVersion: "0.1.4" })];
  const data = {
    nodes: [node("vega", true, true), node("lyra", false, true), node("perseus", false, false)],
    pods: [],
    notReadyPods: [],
    totalRestarts: 0,
    warningEvents: [],
    metricsServer: false,
    upgradePlans: [],
    latestK3s: null,
  };
  s.db
    .insert(integrationSnapshots)
    .values({ id: "k3s", status: "ok", lastPollAt: new Date(), data: JSON.stringify({ id: "k3s", data }) })
    .run();
  const post = (url: string, payload: object = {}) => s.app.inject({ method: "POST", url, headers: jsonH, payload });
  const next = (h: { token: string }) =>
    s.app.inject({
      method: "GET",
      url: "/api/daemon/v1/jobs/next",
      headers: { authorization: `Bearer ${h.token}` },
    });
  const result = (h: { token: string }, id: string, status: string) =>
    s.app.inject({
      method: "POST",
      url: `/api/daemon/v1/jobs/${id}/result`,
      headers: { ...jsonH, authorization: `Bearer ${h.token}` },
      payload: { jobId: id, status, exitCode: status === "succeeded" ? 0 : 1, logTail: "log", finishedAt: null },
    });
  const view = async () =>
    new Map(
      PiUpdateList.parse(
        (await s.app.inject({ method: "GET", url: "/api/cluster/updates", headers: jsonH })).json(),
      ).pis.map((p) => [p.name, p]),
    );
  const plan = (...hs: { hostId: string }[]) =>
    post("/api/actions/pi.update/plan", { input: { hostIds: hs.map((h) => h.hostId) } });
  const queue = (h: { hostId: string }, status = "queued", assignedAt: Date | null = null, createdAt = new Date()) => {
    const id = crypto.randomUUID();
    s.db
      .insert(executorJobs)
      .values({
        id,
        hostId: h.hostId,
        planId: null,
        kind: "host.update",
        spec: JSON.stringify({ kind: "host.update" }),
        status,
        assignedAt,
        createdAt,
      })
      .run();
    return id;
  };
  return { ...s, vega, lyra, perseus, post, next, result, view, plan, queue };
}

describe("pi.update", () => {
  it("updates the Pi that runs the cluster last of those that are on, and leaves the job for one that is off", async () => {
    const c = await cluster();
    const p = Plan.parse((await c.plan(c.perseus, c.vega, c.lyra)).json());
    expect(p.steps.map((s) => s.request)).toEqual([
      { kind: "executor", hostId: c.lyra.hostId, spec: { kind: "host.update" } },
      { kind: "executor", hostId: c.vega.hostId, spec: { kind: "host.update" } },
      { kind: "executor", hostId: c.perseus.hostId, spec: { kind: "host.update" }, whenOn: true },
    ]);
    expect(p.confirm).toBe("update 3 Pis");
    expect(p.warnings.join("\n")).toMatch(
      /no automatic way back[\s\S]*libcamera0\.7[\s\S]*vega runs the cluster[\s\S]*Off now: perseus/,
    );
  });

  it("does not wait for a Pi that is off, and hands it the job days later", async () => {
    const c = await cluster();
    const p = Plan.parse((await c.plan(c.perseus)).json());
    const r = ExecutionResult.parse(
      (await c.post(`/api/actions/plans/${p.id}/execute`, { confirmation: "perseus" })).json(),
    );
    expect(r.status).toBe("succeeded");
    expect((await c.view()).get("perseus")?.job?.state).toBe("waiting");
    expect((await c.plan(c.perseus)).json().message).toMatch(/already waiting/);
    c.db
      .update(executorJobs)
      .set({ createdAt: new Date(Date.now() - 20 * 24 * 60 * MIN) })
      .run();
    expect((await c.next(c.perseus)).json().spec).toEqual({ kind: "host.update" });
  });

  it("refuses an old daemon, a Pi that switched it off, a busy cluster and a machine that is no Pi", async () => {
    const c = await cluster();
    const info = (o: object) =>
      seedSection(c.db, c.lyra.hostId, "host", { ...pveInfo, hostname: "lyra", collectors: ["system"], ...o });
    info({ daemonVersion: "0.1.6" });
    expect((await c.plan(c.lyra)).json().message).toMatch(/needs daemon 0\.1\.7/);
    info({ daemonVersion: "0.1.7" });
    expect((await c.plan(c.lyra)).json().message).toMatch(/does not accept updates/);
    const mac = enrolHost(c.db, { name: "mac", roles: ["workstation"], executor: false }, new Date());
    expect((await c.plan(mac)).statusCode).toBe(404);
    c.queue(c.lyra, "running", new Date());
    expect((await c.plan(c.vega)).json().message).toMatch(/lyra is installing updates now/);
  });

  it("updates one Pi at most when it cannot tell which one runs the cluster", async () => {
    const c = await cluster();
    c.db.delete(integrationSnapshots).run();
    expect((await c.plan(c.lyra, c.vega)).json().message).toMatch(/cannot see now which Pi runs the cluster/);
    expect((await c.plan(c.lyra)).statusCode).toBe(200);
  });
});

describe("handing out Pi updates", () => {
  it("lets one Pi update at a time", async () => {
    const c = await cluster();
    const id = c.queue(c.lyra);
    c.queue(c.perseus);
    expect((await c.next(c.lyra)).json().id).toBe(id);
    expect((await c.next(c.perseus)).statusCode).toBe(204);
    expect((await c.result(c.lyra, id, "succeeded")).statusCode).toBe(200);
    expect((await c.next(c.perseus)).statusCode).toBe(200);
  });

  it("gives a Pi no other kind of job, and other machines no Pi update", async () => {
    const c = await cluster();
    c.db
      .update(executorJobs)
      .set({ kind: "guest.update" })
      .where(eq(executorJobs.id, c.queue(c.lyra)))
      .run();
    expect((await c.next(c.lyra)).statusCode).toBe(204);
    const mac = enrolHost(c.db, { name: "mac", roles: ["workstation"], executor: false }, new Date());
    c.queue(mac);
    expect((await c.next(mac)).statusCode).toBe(403);
  });

  it("calls an update failed when its Pi comes back for work or stays silent too long", async () => {
    const c = await cluster();
    c.queue(c.lyra, "running", new Date());
    expect((await c.next(c.lyra)).statusCode).toBe(204);
    const lyra = (await c.view()).get("lyra")?.job;
    expect(lyra?.state).toBe("failed");
    expect(lyra?.log).toMatch(/may be half installed/);
    c.queue(c.perseus, "running", new Date(Date.now() - 200 * MIN));
    c.queue(c.vega);
    expect((await c.next(c.vega)).statusCode).toBe(200);
    expect((await c.view()).get("perseus")?.job?.state).toBe("failed");
  });

  it("takes back a waiting update, never one that has started", async () => {
    const c = await cluster();
    const cancel = (h: { hostId: string }) => c.post(`/api/cluster/updates/${h.hostId}/cancel`);
    c.queue(c.perseus);
    expect((await cancel(c.perseus)).statusCode).toBe(200);
    expect((await c.view()).get("perseus")?.job).toBeNull();
    const id = c.queue(c.lyra, "running", new Date());
    expect((await cancel(c.lyra)).statusCode).toBe(409);
    // A hub restart gives up on the plan, not on the update: the Pi goes on, and no other one may start meanwhile.
    cancelPending(c.db, { id });
    expect((await c.view()).get("lyra")?.job?.state).toBe("running");
    c.queue(c.vega);
    expect((await c.next(c.vega)).statusCode).toBe(204);
    expect((await c.result(c.lyra, id, "succeeded")).statusCode).toBe(200);
    expect((await c.view()).get("lyra")?.job?.state).toBe("succeeded");
    expect((await c.next(c.vega)).statusCode).toBe(200);
  });

  it("gives a Pi the full time to fetch its job once its turn comes, however long it waited", async () => {
    let now = Date.now();
    let busy = "";
    let polls = 0;
    const c = await cluster({
      now: () => new Date(now),
      // Each time the engine waits, a minute passes: lyra installs for 20, and vega asks for work 2 minutes later.
      sleep: async () => {
        now += MIN;
        polls++;
        for (const h of [c.vega, c.lyra])
          c.db
            .update(hosts)
            .set({ lastSeenAt: new Date(now) })
            .where(eq(hosts.id, h.hostId))
            .run();
        // lyra just came on and got the job that waited for it, before vega asked for its own.
        if (polls === 1) busy = c.queue(c.lyra, "running", new Date(now));
        if (polls === 20) await c.result(c.lyra, busy, "succeeded");
        if (polls === 22) {
          const job = await c.next(c.vega);
          expect(job.statusCode).toBe(200);
          await c.result(c.vega, job.json().id, "succeeded");
        }
      },
    });
    const p = Plan.parse((await c.plan(c.vega)).json());
    const done = await c.post(`/api/actions/plans/${p.id}/execute`, { confirmation: "vega" });
    expect(ExecutionResult.parse(done.json()).status).toBe("succeeded");
    expect(polls).toBe(22);
  });
});

describe("Home", () => {
  it("shows what a Pi reports", async () => {
    const c = await cluster();
    const osUpdates = {
      ok: true,
      checkedAt: new Date().toISOString(),
      pending: 7,
      security: 2,
      removes: [],
      refreshError: null,
    };
    const r = await c.app.inject({
      method: "POST",
      url: "/api/daemon/v1/report",
      headers: { ...jsonH, authorization: `Bearer ${c.lyra.token}` },
      payload: {
        protocol: 1,
        sentAt: new Date().toISOString(),
        host: { ...pveInfo, hostname: "lyra", roles: ["pi"], collectors: ["osUpdates"] },
        osUpdates,
      },
    });
    expect(r.statusCode).toBe(200);
    expect((await c.view()).get("lyra")?.check).toEqual(osUpdates);
  });
  it("does not repeat what was waiting before an update that worked", async () => {
    const c = await cluster();
    const id = c.queue(c.lyra, "running", new Date());
    expect((await c.view()).get("lyra")?.check).toMatchObject({ pending: 42 });
    c.db
      .update(executorJobs)
      .set({ status: "succeeded", finishedAt: new Date(Date.now() + MIN) })
      .where(eq(executorJobs.id, id))
      .run();
    expect((await c.view()).get("lyra")?.check).toBeNull();
  });

  it("names failed updates and waiting security updates, not those of a Pi that is off or in hand", async () => {
    const c = await cluster();
    const items = async () =>
      Overview.parse((await c.app.inject({ method: "GET", url: "/api/overview", headers: jsonH })).json())
        .attention.filter((i) => i.kind.startsWith("pi-"))
        .map((i) => `${i.title}: ${i.detail}`);
    expect(await items()).toEqual(["Security updates waiting on 2 Raspberry Pis: lyra (12), vega (12)"]);
    c.queue(c.lyra);
    c.queue(c.vega, "failed");
    expect(await items()).toEqual([
      "Security updates waiting on vega: vega (12)",
      expect.stringMatching(/^vega: installing updates failed/),
    ]);
  });
});
