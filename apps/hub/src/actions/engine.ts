import { randomUUID } from "node:crypto";
import { desc, eq, and } from "drizzle-orm";
import { z } from "zod";
import { AuditEntry, ExecutionResult, Plan, PlanStep, ReclaimInfo, StepResult } from "@overwatch/protocol";
import type { Db } from "../db/client.ts";
import { actionPlans, auditLog, executorJobs, hosts } from "../db/schema.ts";
import type { EventBus } from "../events.ts";
import { Json, parseJson, toJson } from "../json.ts";
import { parseRoles } from "../integrations/daemons/hosts.ts";
import { OpnWrite } from "../integrations/opnsense/index.ts";
import { cancelPending, JOB_WAIT_MS } from "../jobs.ts";
import { resolveRefs } from "./refs.ts";
import { PlanError, type Action, type ActionContext } from "./types.ts";

export const PLAN_TTL_MS = 30 * 60_000;
const JOB_POLL_MS = 2_000;

type PlanRow = typeof actionPlans.$inferSelect;
const Steps = z.array(PlanStep);
const Warnings = z.array(z.string());

export function audit(
  db: Db,
  e: {
    at: Date;
    actor: string;
    kind: z.infer<typeof AuditEntry>["kind"];
    planId?: string;
    dryRun?: boolean;
    summary: string;
    payload: Json;
  },
): void {
  db.insert(auditLog)
    .values({
      at: e.at,
      actor: e.actor,
      kind: e.kind,
      planId: e.planId ?? null,
      dryRun: e.dryRun ?? null,
      summary: e.summary,
      payload: JSON.stringify(e.payload),
    })
    .run();
}

export function listAudit(db: Db, limit: number): z.infer<typeof AuditEntry>[] {
  return db
    .select()
    .from(auditLog)
    .orderBy(desc(auditLog.id))
    .limit(limit)
    .all()
    .map((r) => ({
      id: r.id,
      at: r.at.toISOString(),
      actor: r.actor,
      kind: AuditEntry.shape.kind.parse(r.kind),
      planId: r.planId,
      dryRun: r.dryRun,
      summary: r.summary,
      payload: parseJson(r.payload, Json),
    }));
}

export function toPlan(row: PlanRow, now: Date): Plan {
  const stored = z.enum(["planned", "executing", "succeeded", "failed", "dry-run-complete"]).parse(row.status);
  return {
    id: row.id,
    actionId: row.actionId,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    input: parseJson(row.input, Json),
    confirm: row.confirm,
    reclaim: row.reclaim ? parseJson(row.reclaim, ReclaimInfo) : null,
    warnings: parseJson(row.warnings, Warnings),
    steps: parseJson(row.steps, Steps),
    status: stored === "planned" && row.expiresAt.getTime() < now.getTime() ? "expired" : stored,
    execution: row.execution ? parseJson(row.execution, ExecutionResult) : null,
  };
}

export function getPlan(db: Db, id: string, now: Date): Plan | null {
  const row = db.select().from(actionPlans).where(eq(actionPlans.id, id)).get();
  return row ? toPlan(row, now) : null;
}

export function listPlans(db: Db, now: Date, limit = 50): Plan[] {
  return db
    .select()
    .from(actionPlans)
    .orderBy(desc(actionPlans.createdAt))
    .limit(limit)
    .all()
    .map((r) => toPlan(r, now));
}

export async function createPlan(
  db: Db,
  action: Action,
  rawInput: Json,
  ctx: ActionContext,
  actor: string,
  bus: EventBus,
): Promise<Plan> {
  let planned;
  try {
    planned = await action.plan(rawInput, ctx);
  } catch (e) {
    if (e instanceof PlanError) throw e;
    // External lookups (Proxmox, OPNsense, ...) failed: say so plainly instead of a bare 500.
    throw new PlanError(`Planning failed: ${e instanceof Error ? e.message : String(e)}`, 502);
  }
  const { draft, input } = planned;
  const now = ctx.now();
  const id = randomUUID();
  db.insert(actionPlans)
    .values({
      id,
      actionId: action.id,
      title: draft.title,
      input: JSON.stringify(input),
      steps: JSON.stringify(draft.steps),
      confirm: draft.confirm,
      reclaim: draft.reclaim ? JSON.stringify(draft.reclaim) : null,
      warnings: JSON.stringify(draft.warnings),
      status: "planned",
      createdAt: now,
      expiresAt: new Date(now.getTime() + PLAN_TTL_MS),
    })
    .run();
  const plan = getPlan(db, id, now);
  if (!plan) throw new Error("plan vanished after insert");
  audit(db, {
    at: now,
    actor,
    kind: "plan",
    planId: id,
    summary: `Planned: ${draft.title}`,
    payload: toJson({ input, steps: draft.steps, reclaim: draft.reclaim, warnings: draft.warnings }),
  });
  bus.emit("plan", id, now);
  return plan;
}

function chooseExecutorHost(db: Db): string {
  for (const h of db.select().from(hosts).where(eq(hosts.executor, true)).all()) {
    if (parseRoles(h).includes("pve")) return h.id;
  }
  throw new Error("no host with role pve and executor enabled");
}

const HOST_TARGETED_KINDS = new Set<string>(["skill-settings", "queue-order"]);
const SKILL_JOB_WAIT_MS = 5 * 60_000;
const JobStatus = z.enum(["queued", "assigned", "running", "succeeded", "failed", "cancelled"]);

type ExecutorStep = Extract<PlanStep["request"], { kind: "executor" }>;
type VerifyStep = Extract<PlanStep["request"], { kind: "verify" }>;

async function runExecutorStep(
  ctx: ActionContext,
  planId: string,
  spec: ExecutorStep,
): Promise<{ ok: boolean; response: Json }> {
  // Host-targeted jobs go to the named host on its next report; installs go to the PVE executor host.
  const hostTargeted = HOST_TARGETED_KINDS.has(spec.spec.kind);
  if (hostTargeted && !spec.hostId) throw new Error(`a ${spec.spec.kind} job needs a target host`);
  const hostId = hostTargeted && spec.hostId ? spec.hostId : chooseExecutorHost(ctx.db);
  const jobId = randomUUID();
  ctx.db
    .insert(executorJobs)
    .values({
      id: jobId,
      hostId,
      planId,
      spec: JSON.stringify(spec.spec),
      kind: spec.spec.kind,
      status: "queued",
      createdAt: ctx.now(),
    })
    .run();
  // A settings edit is applied on the host's next report (seconds), not a long install.
  const deadline = ctx.now().getTime() + (hostTargeted ? SKILL_JOB_WAIT_MS : JOB_WAIT_MS);
  for (;;) {
    const row = ctx.db.select().from(executorJobs).where(eq(executorJobs.id, jobId)).get();
    const status = row ? JobStatus.parse(row.status) : "failed";
    if (row && (status === "succeeded" || status === "failed" || status === "cancelled")) {
      return {
        ok: status === "succeeded",
        response: { jobId, status, exitCode: row.exitCode, logTail: row.logTail.slice(-4000) },
      };
    }
    if (ctx.now().getTime() > deadline) {
      // Never leave a job a daemon could still pick up after the plan has failed.
      const cancelled = cancelPending(ctx.db, { id: jobId }) === 1;
      return { ok: false, response: { jobId, status: "timeout", cancelled } };
    }
    await ctx.sleep(JOB_POLL_MS);
  }
}

// Deploy design: a deploy is not done until the hostname answers through real DNS and real Caddy over normal TLS.
async function runVerify(ctx: ActionContext, step: VerifyStep): Promise<{ ok: boolean; response: Json }> {
  const host = new URL(step.url).hostname;
  let last = "no attempt made";
  for (let attempt = 1; attempt <= step.attempts; attempt++) {
    try {
      const addresses = await ctx.lookup(host);
      if (addresses.length === 0) throw new Error(`${host} does not resolve`);
      const res = await ctx.fetch(step.url, { method: "GET", headers: {}, signal: AbortSignal.timeout(10_000) });
      if (res.status < 500) return { ok: true, response: { url: step.url, status: res.status, attempt, addresses } };
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    if (attempt < step.attempts) await ctx.sleep(step.intervalSec * 1000);
  }
  return { ok: false, response: { url: step.url, attempts: step.attempts, lastError: last } };
}

const WriteResponse = z.json();
function checkWrite(target: string, response: Json): string | null {
  if (target === "opnsense") {
    const r = OpnWrite.safeParse(response);
    if (!r.success) return null;
    if (r.data.result === "failed" || r.data.status === "failed" || r.data.status === "error")
      return `OPNsense reported ${r.data.result ?? r.data.status}`;
    if (r.data.validations && Object.keys(r.data.validations).length > 0)
      return `OPNsense validation failed: ${JSON.stringify(r.data.validations).slice(0, 300)}`;
  }
  return null;
}

// Executions of the same action never overlap (two plans must not take the same CTID).
const lockTails = new Map<string, Promise<unknown>>();
async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (lockTails.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  lockTails.set(key, run);
  return run;
}

// Marks a plan failed (unexpected error, crash recovery) and records why in its execution result.
export function failPlan(db: Db, planId: string, message: string, now: Date): void {
  const row = db.select().from(actionPlans).where(eq(actionPlans.id, planId)).get();
  // Only an execution in progress can fail; never overwrite a finished plan.
  if (!row || row.status !== "executing") return;
  const prev = row.execution ? parseJson(row.execution, ExecutionResult) : null;
  const exec: ExecutionResult = {
    planId,
    dryRun: prev?.dryRun ?? false,
    status: "failed",
    steps: [
      ...(prev?.steps ?? []),
      { stepId: "internal", status: "failed", error: message, startedAt: null, finishedAt: now.toISOString() },
    ],
    startedAt: prev?.startedAt ?? now.toISOString(),
    finishedAt: now.toISOString(),
  };
  db.update(actionPlans)
    .set({ status: "failed", execution: JSON.stringify(exec) })
    .where(and(eq(actionPlans.id, planId), eq(actionPlans.status, "executing")))
    .run();
  cancelPending(db, { planId });
}

// Boot sweep: a hub restart abandons executions mid-flight; fail them and cancel jobs no daemon should still run.
export function recoverInterrupted(db: Db, now: Date): number {
  const rows = db.select().from(actionPlans).where(eq(actionPlans.status, "executing")).all();
  for (const r of rows)
    failPlan(
      db,
      r.id,
      "hub restarted while this plan was executing; any running install was told to stop. Check Proxmox for a partial container and Kea for the reservation before re-planning",
      now,
    );
  return rows.length;
}

export type ExecuteOpts = { confirmation: string; reclaimConfirmation?: string | undefined; actor: string };

// Every step is check-then-create: re-plan from the stored input and refuse to run if the world changed.
async function assertUnchanged(action: Action | undefined, plan: Plan, ctx: ActionContext): Promise<void> {
  if (!action) throw new PlanError(`action ${plan.actionId} is no longer available`, 409);
  let fresh;
  try {
    fresh = await action.plan(plan.input, ctx);
  } catch (e) {
    throw new PlanError(
      `State changed since planning, nothing was executed: ${e instanceof Error ? e.message : String(e)}. Create a new plan.`,
      409,
    );
  }
  // Parsing normalises key order and defaults, so stored and fresh steps compare equal when nothing changed.
  const requests = (steps: PlanStep[]) => JSON.stringify(steps.map((s) => [s.id, PlanStep.parse(s).request]));
  if (requests(fresh.draft.steps) !== requests(plan.steps) || fresh.draft.confirm !== plan.confirm) {
    throw new PlanError(
      "State changed since planning (allocation or existing records differ), nothing was executed. Create a new plan.",
      409,
    );
  }
}

export async function executePlan(
  db: Db,
  ctx: ActionContext,
  action: Action | undefined,
  planId: string,
  opts: ExecuteOpts,
  bus: EventBus,
): Promise<ExecutionResult> {
  const dryRun = ctx.env.dryRun;
  // Dry runs touch nothing, so they don't queue; live executions of one action are serialised.
  return dryRun
    ? runExecution(db, ctx, action, planId, opts, bus)
    : withLock(action?.id ?? planId, () => runExecution(db, ctx, action, planId, opts, bus));
}

async function runExecution(
  db: Db,
  ctx: ActionContext,
  action: Action | undefined,
  planId: string,
  opts: ExecuteOpts,
  bus: EventBus,
): Promise<ExecutionResult> {
  const now = ctx.now();
  const plan = getPlan(db, planId, now);
  if (!plan) throw new PlanError("plan not found", 404);
  if (plan.status === "expired") throw new PlanError("plan expired; create a new plan", 409);
  if (plan.status === "dry-run-complete")
    throw new PlanError("this plan was already dry-run executed; create a new plan to run it for real", 409);
  if (plan.status !== "planned") throw new PlanError(`plan is ${plan.status}`, 409);
  if (opts.confirmation !== plan.confirm) throw new PlanError("confirmation text does not match the plan", 422);
  if (plan.reclaim && opts.reclaimConfirmation !== plan.reclaim.confirm)
    throw new PlanError("this plan reclaims an existing allocation: reclaimConfirmation must match exactly", 422);

  const dryRun = ctx.env.dryRun;
  if (!dryRun) await assertUnchanged(action, plan, ctx);

  const startedAt = ctx.now().toISOString();
  const results: StepResult[] = [];
  const responses = new Map<string, Json>();
  const persist = (status: ExecutionResult["status"], finishedAt: string | null) => {
    const exec: ExecutionResult = { planId, dryRun, status, steps: results, startedAt, finishedAt };
    const planStatus =
      status === "running"
        ? "executing"
        : status === "succeeded"
          ? "succeeded"
          : status === "dry-run"
            ? "dry-run-complete"
            : "failed";
    db.update(actionPlans)
      .set({ execution: JSON.stringify(exec), status: planStatus })
      .where(eq(actionPlans.id, planId))
      .run();
    bus.emit("plan", planId, ctx.now());
    return exec;
  };

  if (!dryRun) {
    const claimed = db
      .update(actionPlans)
      .set({ status: "executing" })
      .where(and(eq(actionPlans.id, planId), eq(actionPlans.status, "planned")))
      .run();
    if (claimed.changes !== 1) throw new PlanError("plan is already executing", 409);
    persist("running", null); // visible immediately, even if the first step takes minutes
  }

  let failed = false;
  try {
    for (const step of plan.steps) {
      if (failed) {
        results.push({ stepId: step.id, status: "skipped", startedAt: null, finishedAt: null });
        continue;
      }
      const t0 = ctx.now().toISOString();
      const req = step.request;
      try {
        if (dryRun) {
          const would: Json =
            req.kind === "http"
              ? {
                  method: req.method,
                  url: ctx.http(req.target)?.urlFor(req) ?? req.path,
                  ...(req.body !== undefined ? { body: req.body } : {}),
                }
              : req.kind === "verify"
                ? { verify: req.url }
                : { enqueue: req.spec };
          results.push({ stepId: step.id, status: "would-send", response: would, startedAt: t0, finishedAt: t0 });
        } else if (req.kind === "http") {
          const client = ctx.http(req.target);
          if (!client) throw new Error(`${req.target} integration is not configured`);
          const body = resolveRefs(req.body, responses);
          const response = await client.request(
            {
              method: req.method,
              path: req.path,
              query: req.query,
              contentType: req.contentType,
              ...(body !== undefined ? { body } : {}),
            },
            WriteResponse,
          );
          const problem = checkWrite(req.target, response);
          responses.set(step.id, response);
          if (problem) failed = true;
          results.push({
            stepId: step.id,
            status: problem ? "failed" : "ok",
            ...(problem ? { error: problem } : {}),
            response,
            startedAt: t0,
            finishedAt: ctx.now().toISOString(),
          });
        } else {
          const r = req.kind === "verify" ? await runVerify(ctx, req) : await runExecutorStep(ctx, planId, req);
          responses.set(step.id, r.response);
          if (!r.ok) failed = true;
          results.push({
            stepId: step.id,
            status: r.ok ? "ok" : "failed",
            response: r.response,
            ...(r.ok ? {} : { error: req.kind === "verify" ? "hostname did not answer" : "executor job failed" }),
            startedAt: t0,
            finishedAt: ctx.now().toISOString(),
          });
        }
      } catch (e) {
        failed = true;
        results.push({
          stepId: step.id,
          status: "failed",
          error: e instanceof Error ? e.message : String(e),
          startedAt: t0,
          finishedAt: ctx.now().toISOString(),
        });
      }
      if (!dryRun) persist("running", null);
    }
  } catch (e) {
    // Anything unexpected must still leave a terminal, visible state.
    failPlan(db, planId, e instanceof Error ? e.message : String(e), ctx.now());
    throw e;
  }

  const final = persist(dryRun ? "dry-run" : failed ? "failed" : "succeeded", ctx.now().toISOString());
  audit(db, {
    at: ctx.now(),
    actor: opts.actor,
    kind: "execute",
    planId,
    dryRun,
    summary: `${dryRun ? "Dry-run of" : "Executed"} ${plan.title}: ${final.status}`,
    payload: toJson({ steps: final.steps, reclaimConfirmed: Boolean(plan.reclaim) }),
  });
  return final;
}
