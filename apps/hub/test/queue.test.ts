import { describe, expect, it } from "vitest";
import { ExecutionResult, Plan, QueueList, ReportResponse } from "@overwatch/protocol";
import { auditLog, executorJobs } from "../src/db/schema.ts";
import { enrolHost } from "../src/integrations/daemons/hosts.ts";
import { fullEnv } from "./helpers.ts";
import { jsonH, setup } from "./world.ts";

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const job = (id: number, state: string, extra: object) => ({
  id,
  title: `#${id} stories`,
  project: null,
  branch: null,
  state,
  phase: null,
  lane: "coderabbit",
  submittedAt: null,
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  peakMemoryBytes: null,
  cpuSeconds: null,
  kind: "lease",
  ...extra,
});

async function world(withReorder = true, canMove: boolean | "absent" = true, dryRun = false) {
  const ctx = await setup({}, { ...fullEnv, OVERWATCH_DRY_RUN: String(dryRun) });
  const mbp = enrolHost(ctx.db, { name: "mbp", roles: ["workstation"], executor: false }, new Date());
  const reorder = (pos: number) => (withReorder ? { canReorder: true, queuePosition: pos } : {});
  const report = async (
    agentQueue: object = {
      ok: true,
      jobs: [
        job(1, "held", { canReorder: false }),
        job(2, "queued", reorder(1)),
        job(3, "queued", reorder(2)),
        job(4, "queued", reorder(3)),
        { ...job(9, "queued", reorder(1)), lane: "qa" },
      ],
      lanes: [{ name: "coderabbit", label: "CodeRabbit", concurrency: 1, running: 0, held: 1, waiting: 3 }],
      ...(canMove === "absent" ? {} : { canMove }),
    },
  ) => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/daemon/v1/report",
      headers: { ...jsonH, ...bearer(mbp.token) },
      payload: {
        protocol: 1,
        sentAt: new Date().toISOString(),
        host: {
          hostname: "mbp",
          os: "macos",
          osVersion: "27",
          kernel: "x",
          arch: "aarch64",
          model: null,
          cpuCount: 8,
          memTotalBytes: 1,
          bootTime: "2026-12-01T00:00:00Z",
          daemonVersion: "0.1.2",
          roles: [],
        },
        agentQueue,
      },
    });
    expect(res.statusCode).toBe(200);
    return ReportResponse.parse(res.json());
  };
  await report();
  return { ...ctx, mbp, report };
}

const stale = (id: number) => job(id, "queued", { canReorder: true });

describe("queue.reorder", () => {
  it("serves lanes and lease fields", async () => {
    const { app } = await world();
    const q = QueueList.parse((await app.inject({ method: "GET", url: "/api/queue" })).json());
    expect(q.lanes).toMatchObject([{ name: "coderabbit", label: "CodeRabbit", held: 1, hostName: "mbp" }]);
    expect(q.jobs.find((j) => j.id === 3)).toMatchObject({ kind: "lease", canReorder: true, queuePosition: 2 });
  });

  it("names a machine that could not read its queue, instead of showing none", async () => {
    const { app, report } = await world();
    const unread = async () => QueueList.parse((await app.inject({ method: "GET", url: "/api/queue" })).json()).unread;
    expect(await unread()).toEqual([]);
    await report({ ok: false, error: "agent-heavy: locked" });
    expect(await unread()).toMatchObject([{ hostName: "mbp", error: "agent-heavy: locked" }]);
  });

  it("keeps the overview job counts to command jobs, not leases", async () => {
    const { app } = await world();
    const o = (await app.inject({ method: "GET", url: "/api/overview" })).json();
    // Leases (held #1, waiting #2 to #4 and #9) are not "agent jobs running/waiting": only command jobs count.
    expect(o.summary).toMatchObject({ queueRunning: 0, queueWaiting: 0 });
  });

  it("counts the same jobs as waiting on every page: a failed one without an end time is not", async () => {
    const { app, report } = await world();
    const command = (id: number, state: string) => job(id, state, { kind: "command" });
    await report({ ok: true, jobs: [command(1, "queued"), command(2, "failed")] });
    const get = async (url: string) => (await app.inject({ method: "GET", url })).json();
    expect((await get("/api/overview")).summary.queueWaiting).toBe(1);
    expect((await get("/api/activity/now")).waiting).toBe(1);
  });

  it("plans a queue-order job for that host, delivers it in the report response and completes on its result", async () => {
    const { plan, execute, mbp, report, app, db, setTick } = await world();
    const p = Plan.parse(
      (await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order: [4, 2, 3] })).json(),
    );
    expect(p.confirm).toBe("coderabbit");
    expect(p.warnings).toEqual([expect.stringContaining("priority-then-ID")]);
    expect(p.steps[0]?.request).toMatchObject({
      kind: "executor",
      hostId: mbp.hostId,
      spec: { kind: "queue-order", lane: "coderabbit", order: [4, 2, 3] },
    });
    const delivered: string[] = [];
    setTick(() => {
      void (async () => {
        const next = (await report()).job;
        if (!next) return;
        delivered.push(next.spec.kind);
        await app.inject({
          method: "POST",
          url: `/api/daemon/v1/jobs/${next.id}/result`,
          headers: { ...jsonH, ...bearer(mbp.token) },
          payload: { jobId: next.id, status: "succeeded", exitCode: 0, logTail: "moved", finishedAt: null },
        });
      })();
    });
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "coderabbit" })).json());
    expect(r.status).toBe("succeeded");
    expect(delivered).toEqual(["queue-order"]);
    expect(db.select().from(executorJobs).get()).toMatchObject({ hostId: mbp.hostId, kind: "queue-order" });
  });

  it("accepts the plain-text form's string ids and warns when nothing changes", async () => {
    const { plan, mbp } = await world();
    const same = await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order: ["2", "3", "4"] });
    expect(Plan.parse(same.json()).warnings).toHaveLength(2);
  });

  it("lists entry titles in the new order in the step description", async () => {
    const { plan, mbp } = await world();
    const p = Plan.parse(
      (await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order: [4, 2, 3] })).json(),
    );
    expect(p.steps[0]?.description).toContain("#4 #4 stories, #2 #2 stories, #3 #3 stories");
  });

  it.each([
    ["a missing older id", [3, 4]],
    ["an extra id", [2, 3, 4, 5]],
    ["the held entry", [1, 2, 3, 4]],
    ["another lane's entry", [2, 3, 9]],
  ])("refuses a stale order: %s", async (_name, order) => {
    const { plan, mbp } = await world();
    const res = await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("changed since you opened it; reload the Queue page");
  });

  it("rejects a duplicate id and an oversized order as invalid input (422)", async () => {
    const { plan, mbp } = await world();
    const dup = await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order: [2, 2, 3] });
    expect(dup.statusCode).toBe(422);
    expect(dup.json().message).toContain("twice");
    const big = await plan("queue.reorder", {
      host: mbp.hostId,
      lane: "coderabbit",
      order: Array.from({ length: 101 }, (_, i) => i + 1),
    });
    expect(big.statusCode).toBe(422);
  });

  it("refuses when no host reports reorderable entries or can move them", async () => {
    const none = await world(false);
    const a = await none.plan("queue.reorder", { host: none.mbp.hostId, lane: "coderabbit", order: [2, 3, 4] });
    expect(a.statusCode).toBe(409);
    expect(a.json().message).toContain("No host can reorder its queue yet");
    const old = await world(true, false);
    const b = await old.plan("queue.reorder", { host: old.mbp.hostId, lane: "coderabbit", order: [2, 3, 4] });
    expect(b.statusCode).toBe(409);
    expect(b.json().message).toContain("No host can reorder");
    const unknown = await world(true, "absent");
    expect(
      (await unknown.plan("queue.reorder", { host: unknown.mbp.hostId, lane: "coderabbit", order: [2, 3, 4] }))
        .statusCode,
    ).toBe(409);
  });

  it("refuses a host whose agent-heavy is too old while another host can reorder", async () => {
    const { plan, mbp, db, report } = await world();
    const old = enrolHost(db, { name: "old", roles: ["workstation"], executor: false }, new Date());
    await report();
    const res = await plan("queue.reorder", { host: old.hostId, lane: "coderabbit", order: [2, 3, 4] });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("too old to reorder");
    expect(mbp.hostId).not.toBe(old.hostId);
  });

  it("rejects a malformed lane", async () => {
    const { plan, mbp } = await world();
    expect((await plan("queue.reorder", { host: mbp.hostId, lane: "Bad Lane", order: [2, 3] })).statusCode).toBe(422);
  });

  it("dry-run enqueues nothing and writes one dry-run audit row", async () => {
    const { plan, execute, mbp, db } = await world(true, true, true);
    const p = Plan.parse(
      (await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order: [4, 2, 3] })).json(),
    );
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "coderabbit" })).json());
    expect(r.status).toBe("dry-run");
    expect(db.select().from(executorJobs).all()).toHaveLength(0);
    const audits = db
      .select()
      .from(auditLog)
      .all()
      .filter((a) => a.kind === "execute");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.dryRun).toBe(true);
  });

  it("records an execute audit row and reports failure when the daemon's moves fail", async () => {
    const { plan, execute, mbp, report, app, db, setTick } = await world();
    const p = Plan.parse(
      (await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order: [4, 2, 3] })).json(),
    );
    setTick(() => {
      void (async () => {
        const next = (await report()).job;
        if (!next) return;
        await app.inject({
          method: "POST",
          url: `/api/daemon/v1/jobs/${next.id}/result`,
          headers: { ...jsonH, ...bearer(mbp.token) },
          payload: {
            jobId: next.id,
            status: "failed",
            exitCode: 1,
            logTail: "failed after 1 of 3 moves",
            finishedAt: null,
          },
        });
      })();
    });
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "coderabbit" })).json());
    expect(r.status).toBe("failed");
    expect(JSON.stringify(r.steps)).toContain("failed after 1 of 3 moves");
    const audits = db
      .select()
      .from(auditLog)
      .all()
      .filter((a) => a.kind === "execute");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.dryRun).toBe(false);
  });

  it("refuses to execute when the queue changed between plan and execute", async () => {
    const { plan, execute, mbp, report, db } = await world();
    const p = Plan.parse(
      (await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order: [4, 2, 3] })).json(),
    );
    await report({
      ok: true,
      jobs: [
        job(2, "queued", { canReorder: true, queuePosition: 1 }),
        job(3, "queued", { canReorder: true, queuePosition: 2 }),
      ],
      canMove: true,
    });
    const res = await execute(p.id, { confirmation: "coderabbit" });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("changed");
    expect(db.select().from(executorJobs).all()).toHaveLength(0);
  });

  it("still executes when a newer entry arrives between plan and execute, and leaves it alone", async () => {
    const { plan, execute, mbp, report, db, app, setTick } = await world();
    const p = Plan.parse(
      (await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order: [4, 2, 3] })).json(),
    );
    const newcomer = { ...job(5, "queued", { canReorder: true, queuePosition: 4 }) };
    const jobs = [
      job(1, "held", { canReorder: false }),
      ...[2, 3, 4].map((i) => job(i, "queued", { canReorder: true, queuePosition: i - 1 })),
      newcomer,
    ];
    await report({ ok: true, jobs, canMove: true });
    const handed: number[][] = [];
    setTick(() => {
      void (async () => {
        const next = (await report({ ok: true, jobs, canMove: true })).job;
        if (!next || next.spec.kind !== "queue-order") return;
        handed.push(next.spec.order);
        await app.inject({
          method: "POST",
          url: `/api/daemon/v1/jobs/${next.id}/result`,
          headers: { ...jsonH, ...bearer(mbp.token) },
          payload: { jobId: next.id, status: "succeeded", exitCode: 0, logTail: "moved", finishedAt: null },
        });
      })();
    });
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "coderabbit" })).json());
    expect(r.status).toBe("succeeded");
    expect(handed).toEqual([[4, 2, 3]]);
    expect(db.select().from(executorJobs).get()).toMatchObject({ status: "succeeded" });
  });

  it("still 409s when an older entry is missing from the order", async () => {
    const { plan, mbp, report } = await world();
    // #1 arrives older than everything in the order below (and is waiting), but is not listed.
    await report({
      ok: true,
      jobs: [1, 2, 3, 4].map((i) => job(i, "queued", { canReorder: true, queuePosition: i })),
      canMove: true,
    });
    const res = await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order: [4, 2, 3] });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("changed since you opened it");
  });

  it("does not hand out a job whose order no longer matches the queue in the same report", async () => {
    const { plan, execute, mbp, report, db, setTick } = await world();
    const p = Plan.parse(
      (await plan("queue.reorder", { host: mbp.hostId, lane: "coderabbit", order: [4, 2, 3] })).json(),
    );
    const delivered: unknown[] = [];
    setTick(() => {
      void (async () => {
        // The queue lost entry 4 before the daemon's next report.
        const handed = (
          await report({
            ok: true,
            jobs: [
              { ...stale(2), queuePosition: 1 },
              { ...stale(3), queuePosition: 2 },
            ],
            canMove: true,
          })
        ).job;
        if (handed) delivered.push(handed);
      })();
    });
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "coderabbit" })).json());
    expect(r.status).toBe("failed");
    expect(delivered).toEqual([]);
    expect(db.select().from(executorJobs).get()).toMatchObject({ status: "failed" });
    expect(JSON.stringify(r.steps)).toContain("queue changed since the plan was made");
  });
});
