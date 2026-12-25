import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ExecutionResult, OsUpdatesSample, Overview, type PiUpdate, PiUpdateList, Plan } from "@overwatch/protocol";
import type { AppDeps } from "../src/app.ts";
import { executorJobs, hosts, integrationSnapshots } from "../src/db/schema.ts";
import { cancelPending } from "../src/jobs.ts";
import { compareDebian, packageDrift } from "../src/packageDrift.ts";
import { enrolHost, readSection } from "../src/integrations/daemons/hosts.ts";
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

describe("package versions", () => {
  it("orders versions like Debian does", () => {
    const sorted = [
      "1.0~rc1-1",
      "1.0-1",
      "1.0-1+b1",
      "1.0-1+deb13u1",
      "1.0-2",
      "1.0a-1",
      "1.0+dfsg-1",
      "1.9-1",
      "1.10-1",
      "1:0.5-1",
    ];
    expect(sorted.toReversed().toSorted(compareDebian)).toEqual(sorted);
    expect(compareDebian("1.0-0", "1.0")).toBe(0);
  });

  it("compares only lists that still hold", async () => {
    const c = await cluster();
    const list = (h: { hostId: string }, packages: object | undefined, minutesAgo = 0) =>
      seedSection(c.db, h.hostId, "osUpdates", {
        ok: true,
        checkedAt: new Date(Date.now() - minutesAgo * MIN).toISOString(),
        pending: 0,
        security: 0,
        removes: [],
        refreshError: null,
        ...(packages ? { packages } : {}),
      });
    const drift = async () => {
      const r = await c.app.inject({ method: "GET", url: "/api/cluster/updates", headers: jsonH });
      expect(r.body).not.toContain("only-here");
      return PiUpdateList.parse(r.json()).drift;
    };
    expect(await drift()).toEqual({ compared: [], notCompared: ["lyra", "perseus", "vega"], shared: 0, packages: [] });

    list(c.lyra, { openssl: "3.5.1-1", adduser: "3.152" }, 5);
    list(c.vega, { openssl: "3.5.10-1", adduser: "3.152", "only-here": "1" }, 5);
    expect(await drift()).toEqual({
      compared: [
        { name: "lyra", behind: 1 },
        { name: "vega", behind: 0 },
      ],
      notCompared: ["perseus"],
      shared: 2,
      packages: [
        {
          name: "openssl",
          versions: [
            { version: "3.5.10-1", on: ["vega"] },
            { version: "3.5.1-1", on: ["lyra"] },
          ],
        },
      ],
    });

    // An update that is only waiting changes nothing; one that ended after the list was made may have, also when it failed.
    const id = c.queue(c.lyra);
    expect((await drift()).notCompared).toEqual(["perseus"]);
    c.db.update(executorJobs).set({ status: "failed", finishedAt: new Date() }).where(eq(executorJobs.id, id)).run();
    expect((await drift()).notCompared).toEqual(["lyra", "perseus"]);
    // Asking for the next one does not make the old list true again.
    const again = c.queue(c.lyra, "queued", null, new Date(Date.now() + MIN));
    expect((await drift()).notCompared).toEqual(["lyra", "perseus"]);
    // A check that was under way when the update started ends later than that start.
    c.db
      .update(executorJobs)
      .set({ status: "running", assignedAt: new Date(Date.now() - MIN) })
      .where(eq(executorJobs.id, again))
      .run();
    list(c.lyra, { adduser: "3.152" });
    expect((await drift()).notCompared).toEqual(["lyra", "perseus"]);
    c.db
      .update(executorJobs)
      .set({ status: "succeeded", finishedAt: new Date(Date.now() - MIN) })
      .where(eq(executorJobs.id, again))
      .run();
    expect((await drift()).notCompared).toEqual(["perseus"]);
    // Nothing new comes from a Pi that no longer checks, nor from a check that failed.
    seedSection(c.db, c.vega.hostId, "osUpdates", { ok: false, error: "no apt" });
    seedSection(c.db, c.lyra.hostId, "host", { ...pveInfo, hostname: "lyra", roles: ["pi"], collectors: ["system"] });
    expect((await drift()).compared).toEqual([]);
  });

  it("knows what a Pi that is off on purpose has, not one that stopped answering", async () => {
    const pi = (name: string, o: Partial<PiUpdate>): PiUpdate => ({
      hostId: name,
      name,
      online: false,
      asleep: false,
      controlPlane: false,
      blocked: null,
      check: null,
      job: null,
      ...o,
    });
    const c = await cluster();
    for (const h of [c.perseus, c.lyra])
      seedSection(c.db, h.hostId, "osUpdates", {
        ok: true,
        checkedAt: new Date().toISOString(),
        pending: 0,
        security: 0,
        removes: [],
        refreshError: null,
        packages: { adduser: "3.152" },
      });
    const d = packageDrift(c.db, [
      pi("perseus", { hostId: c.perseus.hostId, asleep: true }),
      pi("lyra", { hostId: c.lyra.hostId }),
    ]);
    expect(d).toMatchObject({ compared: [{ name: "perseus", behind: 0 }], notCompared: ["lyra"] });
  });
});

describe("Home", () => {
  it("shows what a Pi reports", async () => {
    const c = await cluster();
    const packages = { adduser: "3.152" };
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
        osUpdates: { ...osUpdates, packages },
      },
    });
    expect(r.statusCode).toBe(200);
    expect((await c.view()).get("lyra")?.check).toEqual(osUpdates);
    expect(readSection(c.db, c.lyra.hostId, "osUpdates", OsUpdatesSample)).toEqual({ ...osUpdates, packages });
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
