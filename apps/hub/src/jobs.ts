import { and, asc, eq, inArray, lt } from "drizzle-orm";
import { ExecutorJob } from "@overwatch/protocol";
import type { Db } from "./db/client.ts";
import { executorJobs } from "./db/schema.ts";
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
    .where(and(target, inArray(executorJobs.status, ["queued", "assigned", "running"])))
    .run().changes;
}

type JobKind = ExecutorJob["spec"]["kind"];

export function nextJobFor(db: Db, hostId: string, now: Date, kind: JobKind): ExecutorJob | null {
  const oldest = new Date(now.getTime() - JOB_QUEUE_MAX_AGE_MS);
  // Stale queued jobs are cancelled rather than left to be handed out later.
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
