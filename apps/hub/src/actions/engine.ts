import { randomUUID } from "node:crypto";
import { desc, eq, and, gte, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { AuditEntry, ExecutionResult, HostInfo, Plan, PlanStep, ReclaimInfo, StepResult } from "@overwatch/protocol";
import type { Db } from "../db/client.ts";
import { actionPlans, auditLog, executorJobs } from "../db/schema.ts";
import type { EventBus } from "../events.ts";
import { Json, parseJson, toJson } from "../json.ts";
import type { HttpClient } from "../http.ts";
import { readSection } from "../integrations/daemons/hosts.ts";
import { OpnWrite } from "../integrations/opnsense/index.ts";
import { cancelPending, JOB_QUEUE_MAX_AGE_MS, JOB_WAIT_MS, updatingPi } from "../jobs.ts";
import { compareSemver, Semver } from "../releases.ts";
import { GUESTS_AT_ONCE, lastFailedAt } from "./guestUpdate.ts";
import { resolveRefs } from "./refs.ts";
import { PlanError, type Action, type ActionContext } from "./types.ts";

export const PLAN_TTL_MS = 30 * 60_000;
const JOB_POLL_MS = 2_000;
// First daemon that runs container updates side by side; an older one takes them one by one.
const PARALLEL_DAEMON = "0.1.9";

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
  if (!row) return null;
  const plan = toPlan(row, now);
  const live = liveSteps(db, plan);
  return live ? { ...plan, live } : plan;
}

const LIVE_LOG = 8000;

function liveSteps(db: Db, plan: Plan): Plan["live"] {
  const e = plan.execution;
  const ended = new Set(e?.steps.map((s) => s.stepId));
  const left = plan.steps.filter((s) => !ended.has(s.id));
  if (plan.status !== "executing" || !e || !left[0]) return undefined;
  if (waiting.has(plan.id)) {
    const front = db
      .select()
      .from(actionPlans)
      .where(and(eq(actionPlans.status, "executing"), eq(actionPlans.actionId, plan.actionId)))
      .all()
      .find((p) => !waiting.has(p.id));
    return [{ stepId: left[0].id, state: "waiting", since: e.startedAt, waitsFor: front?.title ?? null, log: "" }];
  }
  const jobs = db.select().from(executorJobs).where(eq(executorJobs.planId, plan.id)).all();
  return (plan.actionId === GUEST_UPDATE ? left : left.slice(0, 1)).map((step) => {
    const req = step.request;
    const job = jobs.find(
      (j) => req.kind === "executor" && j.hostId === req.hostId && j.spec === JSON.stringify(req.spec),
    );
    const guest = guestUpdateOf(step);
    if (guest && !job) {
      const first = guestLine.get(guest.vmid)?.[0];
      const waitsFor = first && first.id !== plan.id ? first.title : null;
      return { stepId: step.id, state: "waiting", since: e.startedAt, waitsFor, log: "" };
    }
    return {
      stepId: step.id,
      state: job?.status === "queued" ? "starting" : "running",
      since: (job?.assignedAt ?? job?.createdAt)?.toISOString() ?? e.steps.at(-1)?.finishedAt ?? e.startedAt,
      waitsFor: null,
      log: job?.logTail.slice(-LIVE_LOG) ?? "",
    };
  });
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

// Applied on the host's next report (seconds), unlike an install or an update that runs for minutes.
const REPORT_JOB_KINDS = new Set<string>(["skill-settings", "queue-order", "wake"]);
const REPORT_JOB_WAIT_MS = 5 * 60_000;
const JobStatus = z.enum(["queued", "assigned", "running", "succeeded", "failed", "cancelled"]);

type ExecutorStep = Extract<PlanStep["request"], { kind: "executor" }>;
type VerifyStep = Extract<PlanStep["request"], { kind: "verify" }>;

async function runExecutorStep(
  ctx: ActionContext,
  planId: string,
  spec: ExecutorStep,
): Promise<{ ok: boolean; response: Json }> {
  if (!spec.hostId) throw new Error(`a ${spec.spec.kind} job needs a target host`);
  const hostId = spec.hostId;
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
  if (spec.whenOn) return { ok: true, response: { jobId, status: "waits until the machine is on" } };
  const waitMs = REPORT_JOB_KINDS.has(spec.spec.kind) ? REPORT_JOB_WAIT_MS : JOB_WAIT_MS;
  let since = ctx.now().getTime();
  for (;;) {
    const row = ctx.db.select().from(executorJobs).where(eq(executorJobs.id, jobId)).get();
    const status = row ? JobStatus.parse(row.status) : "failed";
    if (row && (status === "succeeded" || status === "failed" || status === "cancelled")) {
      return {
        ok: status === "succeeded",
        response: { jobId, status, exitCode: row.exitCode, logTail: row.logTail.slice(-4000) },
      };
    }
    // A Pi waiting for its turn is not late: another one may be updating for longer than a job may be queued.
    if (spec.spec.kind === "host.update" && status === "queued" && updatingPi(ctx.db, ctx.now()) !== null)
      since = ctx.now().getTime();
    const waited = ctx.now().getTime() - since;
    // The daemon is never given a job that was queued this long, so waiting on is pointless.
    if (waited > waitMs || (status === "queued" && waited > JOB_QUEUE_MAX_AGE_MS)) {
      // Never leave a job a daemon could still pick up after the plan has failed.
      const cancelled = cancelPending(ctx.db, { id: jobId }) === 1;
      return { ok: false, response: { jobId, status: "timeout", cancelled } };
    }
    await ctx.sleep(JOB_POLL_MS);
  }
}

const GUEST_UPDATE = "guest.update";
type GuestUpdate = Extract<ExecutorStep["spec"], { kind: typeof GUEST_UPDATE }>;
const guestUpdateOf = ({ request: r }: PlanStep): GuestUpdate | null =>
  r.kind === "executor" && r.spec.kind === GUEST_UPDATE ? r.spec : null;

// Plans with an update of this container in hand, in order: the first has its turn, the others wait for it.
const guestLine = new Map<number, Plan[]>();

function machineFull(db: Db, hostId: string | null | undefined): boolean {
  if (!hostId) return false;
  const version = Semver.safeParse(readSection(db, hostId, "host", HostInfo)?.daemonVersion);
  const sideBySide = version.success && compareSemver(version.data, PARALLEL_DAEMON) >= 0;
  const open = db
    .select({ id: executorJobs.id })
    .from(executorJobs)
    .where(
      and(
        eq(executorJobs.hostId, hostId),
        eq(executorJobs.kind, GUEST_UPDATE),
        inArray(executorJobs.status, ["queued", "assigned", "running"]),
      ),
    )
    .all();
  return open.length >= (sideBySide ? GUESTS_AT_ONCE : 1);
}

/** A machine that is off would otherwise let every next update wait its full time too. */
const notPickedUp = (db: Db, hostId: string | null | undefined, since: Date): boolean =>
  Boolean(hostId) &&
  db
    .select({ id: executorJobs.id })
    .from(executorJobs)
    .where(
      and(
        eq(executorJobs.hostId, hostId ?? ""),
        eq(executorJobs.kind, GUEST_UPDATE),
        eq(executorJobs.status, "cancelled"),
        isNull(executorJobs.assignedAt),
        gte(executorJobs.finishedAt, since),
      ),
    )
    .get() !== undefined;

/** Updates of one container take turns; different containers run side by side, as many as their machine takes at once. */
async function runGuestUpdate(
  ctx: ActionContext,
  action: Action | undefined,
  plan: Plan,
  req: ExecutorStep,
  { vmid, scope }: GuestUpdate,
): Promise<{ ok: boolean; response: Json }> {
  const line = guestLine.get(vmid) ?? [];
  const waited = line.length > 0;
  const since = new Date();
  line.push(plan);
  guestLine.set(vmid, line);
  try {
    return await withLock(`guest:${vmid}`, async () => {
      // It was planned without knowing that, and once it succeeds the snapshot from before the failed one is deleted.
      const failedAt = req.hostId ? lastFailedAt(ctx.db, req.hostId, vmid) : null;
      if (failedAt && failedAt.getTime() >= Date.parse(plan.createdAt))
        throw new Error(
          "Not started: an update of this container failed after this one was planned. Look at that first, then update it again.",
        );
      // The one before it may have filled the disk of the container: refuses what a new plan would refuse now.
      if (waited) await action?.plan({ vmids: [vmid], scope }, ctx);
      while (machineFull(ctx.db, req.hostId)) await ctx.sleep(JOB_POLL_MS);
      if (notPickedUp(ctx.db, req.hostId, since))
        throw new Error("Not started: the machine did not pick up the updates before this one. Is it on?");
      return runExecutorStep(ctx, plan.id, req);
    });
  } finally {
    line.shift();
    if (line.length === 0) guestLine.delete(vmid);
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

const CurrentResource = z.object({ data: z.record(z.string(), z.json()) });
type HttpStep = Extract<PlanStep["request"], { kind: "http" }>;

// An install takes minutes, so the list read while planning may be old: writing that back would drop newer members.
async function withCurrentList(client: HttpClient, req: HttpStep, body: Json | undefined): Promise<Json | undefined> {
  if (!req.addToList) return body;
  const { field, values } = req.addToList;
  const planned = z.record(z.string(), z.json()).parse(body);
  const now = (await client.get(req.path, CurrentResource)).data[field];
  // A list that had others and is now gone means the resource picks its members another way: do not turn that off.
  if (now === undefined && planned[field] !== values.join(","))
    throw new Error(`${req.path} no longer has a "${field}" list; it was changed meanwhile, so nothing was written`);
  const current = z
    .string()
    .default("")
    .parse(now)
    .split(",")
    .flatMap((s) => (s.trim() ? [s.trim()] : []));
  return { ...planned, [field]: [...new Set([...current, ...values])].join(",") };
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

// Plans asked to execute, executions per action, and the plans that wait for their turn.
const inFlight = new Set<string>();
const active = new Map<string, number>();
const waiting = new Set<string>();

// Executions of the same action never overlap (two plans must not take the same CTID).
const lockTails = new Map<string, Promise<unknown>>();
async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (lockTails.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  lockTails.set(key, run);
  const done = () => {
    if (lockTails.get(key) === run) lockTails.delete(key);
  };
  run.then(done, done);
  return run;
}

// Marks a plan failed (unexpected error, crash recovery) and records why in its execution result.
// `refused`: it never sent anything.
export function failPlan(
  db: Db,
  planId: string,
  message: string,
  now: Date,
  stepId: "internal" | "refused" = "internal",
): void {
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
      { stepId, status: "failed", error: message, startedAt: null, finishedAt: now.toISOString() },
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
      "hub restarted while this plan was executing; any running install was told to stop, a running container or Pi update finishes on its own. Check Proxmox for a partial container and Kea for the reservation before re-planning",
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
  // Dry runs touch nothing, so they don't queue; live executions of one action are serialised.
  if (ctx.env.dryRun) return runExecution(db, ctx, action, planId, opts, bus);
  // A second tap must not queue the same plan behind itself.
  if (inFlight.has(planId)) throw new PlanError("plan is already executing", 409);
  // Container updates take turns per container instead (runGuestUpdate).
  const key = action && action.id !== GUEST_UPDATE ? action.id : planId;
  const ahead = active.get(key) ?? 0;
  if (ahead > 0) {
    // It may take long before its turn comes: check it and mark it started now, so the page can say what it waits for.
    checkPlan(db, planId, opts, ctx.now());
    waiting.add(planId);
    const startedAt = ctx.now().toISOString();
    const exec: ExecutionResult = { planId, dryRun: false, status: "running", steps: [], startedAt, finishedAt: null };
    db.update(actionPlans)
      .set({ status: "executing", execution: JSON.stringify(exec) })
      .where(eq(actionPlans.id, planId))
      .run();
    bus.emit("plan", planId, ctx.now());
  }
  inFlight.add(planId);
  active.set(key, ahead + 1);
  try {
    return await withLock(key, () => runExecution(db, ctx, action, planId, opts, bus));
  } finally {
    inFlight.delete(planId);
    const left = (active.get(key) ?? 1) - 1;
    if (left > 0) active.set(key, left);
    else active.delete(key);
  }
}

function checkPlan(db: Db, planId: string, opts: ExecuteOpts, now: Date): Plan {
  const plan = getPlan(db, planId, now);
  if (!plan) throw new PlanError("plan not found", 404);
  if (plan.status === "expired") throw new PlanError("plan expired; create a new plan", 409);
  if (plan.status === "dry-run-complete")
    throw new PlanError("this plan was already dry-run executed; create a new plan to run it for real", 409);
  if (plan.status !== "planned") throw new PlanError(`plan is ${plan.status}`, 409);
  if (opts.confirmation !== plan.confirm) throw new PlanError("confirmation text does not match the plan", 422);
  if (plan.reclaim && opts.reclaimConfirmation !== plan.reclaim.confirm)
    throw new PlanError("this plan reclaims an existing allocation: reclaimConfirmation must match exactly", 422);
  return plan;
}

/** What this plan waited for went wrong: it was confirmed without knowing that. */
function assertNoneFailed(db: Db, plan: Plan): void {
  const since = plan.execution?.startedAt ?? plan.createdAt;
  const failed = db
    .select()
    .from(actionPlans)
    .where(and(eq(actionPlans.status, "failed"), eq(actionPlans.actionId, plan.actionId)))
    .all()
    .find((p) => {
      const end = p.execution ? parseJson(p.execution, ExecutionResult).finishedAt : null;
      return end !== null && Date.parse(end) >= Date.parse(since);
    });
  if (failed)
    throw new PlanError(
      `Nothing was executed: "${failed.title}" failed while this one waited for it. Look at that first, then plan this again.`,
      409,
    );
}

async function runExecution(
  db: Db,
  ctx: ActionContext,
  action: Action | undefined,
  planId: string,
  opts: ExecuteOpts,
  bus: EventBus,
): Promise<ExecutionResult> {
  // One that waited for its turn was checked and marked as executing when it was confirmed.
  const waited = waiting.has(planId);
  const row = waited ? getPlan(db, planId, ctx.now()) : null;
  const plan = row ?? checkPlan(db, planId, opts, ctx.now());

  const dryRun = ctx.env.dryRun;
  if (!dryRun) {
    try {
      if (waited) assertNoneFailed(db, plan);
      await assertUnchanged(action, plan, ctx);
    } catch (e) {
      if (waited) {
        failPlan(db, planId, e instanceof Error ? e.message : String(e), ctx.now(), "refused");
        bus.emit("plan", planId, ctx.now());
      }
      throw e;
    } finally {
      waiting.delete(planId);
    }
  }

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

  if (!dryRun && waited) persist("running", null);
  else if (!dryRun) {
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
    const runStep = async (step: PlanStep): Promise<void> => {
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
          const send = async () => {
            const body = await withCurrentList(client, req, resolveRefs(req.body, responses));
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
            return { body, response };
          };
          // Two plans adding to one list take turns, or the second would write back a list without the first's members.
          const { body, response } = await (req.addToList ? withLock(`list:${req.path}`, send) : send());
          const problem = checkWrite(req.target, response);
          responses.set(step.id, response);
          if (problem) failed = true;
          results.push({
            stepId: step.id,
            status: problem ? "failed" : "ok",
            ...(problem ? { error: problem } : {}),
            // What a merged list became is only known here, so the record keeps it.
            response: req.addToList ? { sent: body ?? null, response } : response,
            startedAt: t0,
            finishedAt: ctx.now().toISOString(),
          });
        } else {
          const guest = guestUpdateOf(step);
          const r =
            req.kind === "verify"
              ? await runVerify(ctx, req)
              : guest
                ? await runGuestUpdate(ctx, action, plan, req, guest)
                : await runExecutorStep(ctx, planId, req);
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
    };
    // Containers have nothing to do with each other: they update side by side, and one that fails stops no other.
    // allSettled: a step whose result could not be saved is saved with the others at the end.
    if (!dryRun && plan.actionId === GUEST_UPDATE) await Promise.allSettled(plan.steps.map(runStep));
    else
      for (const step of plan.steps) {
        if (failed) results.push({ stepId: step.id, status: "skipped", startedAt: null, finishedAt: null });
        else await runStep(step);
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
