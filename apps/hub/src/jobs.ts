import { and, asc, eq, inArray, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { ExecutionResult, ExecutorJob, PlanStep } from "@overwatch/protocol";
import type { Db } from "./db/client.ts";
import { actionPlans, executorJobs } from "./db/schema.ts";
import { parseJson } from "./json.ts";

// A queued job nobody picked up within this time is stale: the daemon never receives it.
export const JOB_QUEUE_MAX_AGE_MS = 15 * 60_000;
// The daemon's own per-job timeout is 2 h; its deadline is passed in the job, and the hub waits longer.
export const JOB_RUN_BUDGET_MS = 2 * 3600_000;
export const JOB_WAIT_MS = JOB_QUEUE_MAX_AGE_MS + JOB_RUN_BUDGET_MS + 15 * 60_000;

// Jobs the hub gave up on: the daemon must never pick them up, and a running one is told to stop
// (its next progress report gets 409, on which the daemon kills the install). Leaving it running
// would let an install finish after its plan was reported failed: an unpublished, unbacked-up orphan.
export function cancelPending(db: Db, where: { id: string } | { planId: string }): number {
  const target = "id" in where ? eq(executorJobs.id, where.id) : eq(executorJobs.planId, where.planId);
  return db
    .update(executorJobs)
    .set({ status: "cancelled", finishedAt: new Date() })
    .where(
      and(
        target,
        or(
          eq(executorJobs.status, "queued"),
          // A Pi finishes an update it has started whatever the hub says, and until then no other Pi may start.
          and(inArray(executorJobs.status, ["assigned", "running"]), ne(executorJobs.kind, "host.update")),
        ),
      ),
    )
    .run().changes;
}

type JobKind = ExecutorJob["spec"]["kind"];

/** Containers whose update runs now or is still to come in a plan that was started. */
export function updatingGuests(db: Db): Set<number> {
  const rows = db
    .select()
    .from(actionPlans)
    .where(and(eq(actionPlans.actionId, "guest.update"), eq(actionPlans.status, "executing")))
    .all();
  return new Set(
    rows.flatMap((p) => {
      const ended = new Set(p.execution ? parseJson(p.execution, ExecutionResult).steps.map((s) => s.stepId) : []);
      return parseJson(p.steps, z.array(PlanStep)).flatMap((s) =>
        s.request.kind === "executor" && s.request.spec.kind === "guest.update" && !ended.has(s.id)
          ? [s.request.spec.vmid]
          : [],
      );
    }),
  );
}

/**
 * The Raspberry Pi that is installing updates now: they take turns, so the cluster never loses more than one. A Pi that asks
 * for work while its update is still open was restarted meanwhile, and one that stays silent for longer than an update may
 * take is gone: both count as failed.
 */
export function updatingPi(db: Db, now: Date, askedBy?: string): string | null {
  const open = and(eq(executorJobs.kind, "host.update"), inArray(executorJobs.status, ["assigned", "running"]));
  db.update(executorJobs)
    .set({
      status: "failed",
      finishedAt: now,
      logTail: sql`${executorJobs.logTail} || ${"\nThe Pi or its daemon restarted or lost contact during the update, so nobody heard how it ended and it may be half installed. Update it again: that first finishes what was cut off.\n"}`,
    })
    .where(
      and(
        open,
        or(
          lt(executorJobs.assignedAt, new Date(now.getTime() - JOB_RUN_BUDGET_MS - JOB_QUEUE_MAX_AGE_MS)),
          askedBy ? eq(executorJobs.hostId, askedBy) : undefined,
        ),
      ),
    )
    .run();
  return db.select().from(executorJobs).where(open).get()?.hostId ?? null;
}

export function nextJobFor(db: Db, hostId: string, now: Date, kind: JobKind): ExecutorJob | null {
  const oldest = new Date(now.getTime() - JOB_QUEUE_MAX_AGE_MS);
  // Stale queued jobs are cancelled rather than left to be handed out later. A Pi's update waits until the Pi is on.
  if (kind === "host.update") {
    if (updatingPi(db, now, hostId)) return null;
  } else
    db.update(executorJobs)
      .set({ status: "cancelled", finishedAt: now })
      .where(
        and(
          eq(executorJobs.hostId, hostId),
          eq(executorJobs.kind, kind),
          eq(executorJobs.status, "queued"),
          lt(executorJobs.createdAt, oldest),
        ),
      )
      .run();
  const job = db
    .select()
    .from(executorJobs)
    .where(and(eq(executorJobs.hostId, hostId), eq(executorJobs.kind, kind), eq(executorJobs.status, "queued")))
    .orderBy(asc(executorJobs.createdAt))
    .limit(1)
    .get();
  if (!job) return null;
  const claimed = db
    .update(executorJobs)
    .set({ status: "assigned", assignedAt: now })
    .where(and(eq(executorJobs.id, job.id), eq(executorJobs.status, "queued")))
    .run();
  if (claimed.changes !== 1) return null;
  return {
    id: job.id,
    createdAt: job.createdAt.toISOString(),
    deadline: new Date(now.getTime() + JOB_RUN_BUDGET_MS).toISOString(),
    spec: parseJson(job.spec, ExecutorJob.shape.spec),
  };
}
