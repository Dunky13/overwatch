import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, Navigate, useLocation, useSearchParams } from "react-router";
import { z } from "zod";
import type { ActionDefinitionView, Plan, StepResult } from "@overwatch/protocol";
import {
  confirmationMatches,
  buildInput,
  parseFormSchema,
  variantKey,
  variantLabel,
  type Variant,
} from "../actionForm.ts";
import { errorMessage } from "../api.ts";
import { useActions, useAudit, useCreatePlan, useExecutePlan, usePlan, usePlans } from "../queries.ts";
import { locate } from "../nav.ts";
import { safeAppPath } from "../url.ts";
import { Async, Badge, Empty, ErrorState, Loading, PageHeader, Section, Time, type Tone } from "../ui.tsx";

type Action = z.infer<typeof ActionDefinitionView>;
type PlanT = z.infer<typeof Plan>;
type StepResultT = z.infer<typeof StepResult>;

const PLAN_TONE: Record<PlanT["status"], Tone> = {
  planned: "info",
  executing: "info",
  succeeded: "ok",
  failed: "bad",
  expired: "muted",
  "dry-run-complete": "ok",
};
const PLAN_LABEL: Record<PlanT["status"], string> = {
  planned: "Planned",
  executing: "Executing",
  succeeded: "Succeeded",
  failed: "Failed",
  expired: "Expired",
  "dry-run-complete": "Practice run, nothing changed",
};
const STEP_TONE: Record<StepResultT["status"], Tone> = {
  ok: "ok",
  failed: "bad",
  skipped: "muted",
  "would-send": "info",
};

const STEP_LABEL: Record<StepResultT["status"], string> = {
  ok: "Done",
  failed: "Failed",
  skipped: "Not started",
  "would-send": "Would send",
};

const LIVE_LABEL = { waiting: "Waiting", starting: "Starting", running: "Running" };

const pretty = (v: unknown): string => JSON.stringify(v, null, 2);

// ---------- plan review ----------

// What a job on a machine answered: its log is for reading, not for showing as JSON.
const JobAnswer = z.object({ logTail: z.string() });
/** Terminal output without colour codes, and with progress bars that redraw a line as lines. */
// eslint-disable-next-line no-control-regex
const plainLog = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r\n?/g, "\n");

function Log({ text, follow = false }: { text: string; follow?: boolean }) {
  const box = useRef<HTMLPreElement>(null);
  // Stay at the end while it grows, unless the owner scrolled up to read.
  const atEnd = useRef(true);
  useEffect(() => {
    if (follow && atEnd.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [follow, text]);
  return (
    <pre
      ref={box}
      className="mono small log-text"
      tabIndex={0}
      role="region"
      aria-label="Log"
      onScroll={(e) => {
        const p = e.currentTarget;
        atEnd.current = p.scrollHeight - p.scrollTop - p.clientHeight < 40;
      }}
    >
      {plainLog(text)}
    </pre>
  );
}

/** The hub was cut off while this step was in hand, so it may have gone on. Only container updates have several in hand. */
function unheard(plan: PlanT, stepId: string): boolean {
  const results = plan.execution?.steps ?? [];
  if (plan.status !== "failed" || !results.some((r) => r.stepId === "internal")) return false;
  const left = plan.steps.filter((s) => !results.some((r) => r.stepId === s.id));
  return (plan.actionId === "guest.update" ? left : left.slice(0, 1)).some((s) => s.id === stepId);
}

/** Where a plan that was started stands, at the top: which step, or how it ended. */
function Progress({ plan }: { plan: PlanT }) {
  const box = useRef<HTMLDivElement>(null);
  const e = plan.execution;
  const executing = plan.status === "executing";
  // The confirm button is at the bottom: bring what happens now into view once it starts.
  useEffect(() => {
    if (executing) box.current?.scrollIntoView({ block: "center" });
  }, [executing]);
  if (!e || e.dryRun) return null;
  const total = plan.steps.length;
  const done = e.steps.filter((s) => s.status === "ok").length;
  // A failure outside the steps (refused at its turn, hub restart) has a result that belongs to no step.
  const outside = e.steps.find((s) => !plan.steps.some((p) => p.id === s.stepId));
  const wrong = e.steps.filter((s) => s.status === "failed" && s !== outside);
  const failed = wrong[0];
  const failedAt = plan.steps.findIndex((s) => s.id === failed?.stepId);
  const left = e.steps.filter((s) => s.status === "skipped").length;
  const unknown = plan.steps.filter((s) => unheard(plan, s.id)).length;
  // Container updates run side by side, and one that fails stops no other. Everything else goes step by step.
  const sideBySide = plan.actionId === "guest.update";
  const running = plan.live?.filter((l) => l.state !== "waiting").length ?? 0;
  const waits = running === 0 ? plan.live?.[0] : undefined;
  return (
    <div
      ref={box}
      className={`banner plan-progress ${executing ? "banner-info" : e.status === "succeeded" ? "banner-ok" : "banner-bad"}`}
      role="status"
    >
      {executing ? (
        <>
          <strong>
            {waits
              ? `Waits for ${waits.waitsFor ? `"${waits.waitsFor}"` : "another run"}`
              : total > 1 && sideBySide
                ? `${e.steps.length} of ${total} finished${wrong.length > 0 ? ` (${wrong.length} failed)` : ""}, ${running} running now`
                : total > 1
                  ? `Working on step ${Math.min(e.steps.length + 1, total)} of ${total}`
                  : "Working on it"}
          </strong>
          {total > 1 ? (
            <progress max={total} value={e.steps.length} aria-label={`${e.steps.length} of ${total} steps finished`} />
          ) : null}
          <span>
            {waits ? "It starts by itself when that is done. " : ""}You can leave this page; it goes on without you.
          </span>
        </>
      ) : e.status === "succeeded" ? (
        <strong>{total > 1 ? `All ${total} steps are done.` : "Done."}</strong>
      ) : (
        <>
          <strong>
            {total > 1 && failedAt >= 0
              ? sideBySide
                ? `${wrong.length} of ${total} failed.`
                : `Stopped: step ${failedAt + 1} of ${total} failed.`
              : "Failed."}
          </strong>
          <span>
            {done > 0 ? `${done} done${sideBySide ? "" : " before it"}. ` : ""}
            {left > 0 ? `${left} not started. ` : ""}
            {unknown > 0 ? `${unknown} unknown. ` : ""}
            {[JobAnswer.safeParse(failed?.response).success ? "Its log is below." : failed?.error, outside?.error]
              .filter(Boolean)
              .join(" ")}
          </span>
        </>
      )}
      {executing ? null : (
        <span className="small">
          Finished <Time iso={e.finishedAt} />
        </span>
      )}
    </div>
  );
}

// One button instead of typing (ADR 0001, decision 9): a start or restart destroys nothing, an update takes a snapshot
// first, a backup job only gains members or is switched on, a backup leaves the older ones alone, and aligning without deletions only corrects records.
const ONE_TAP = new Map([
  ["start", "Start"],
  ["reboot", "Restart"],
]);
const oneTap = (plan: PlanT): string | null => {
  const [step, ...more] = plan.steps;
  if (!step || plan.reclaim) return null;
  if (plan.actionId === "guest.update" && plan.steps.every((s) => s.request.kind === "executor"))
    return `Update ${more.length > 0 ? `${plan.steps.length} containers` : plan.confirm}`;
  // With deletions among them it asks for "delete N" instead.
  if (plan.actionId === "homelab.align" && plan.confirm === "align") return "Align";
  if (more.length > 0) return null;
  if (plan.actionId === "proxmox.backup-job" && step.id === "change") return "Change the backup";
  if (plan.actionId === "proxmox.backup-now" && step.id === "backup") return `Back up ${plan.confirm} now`;
  const verb = plan.actionId === "proxmox.power" ? ONE_TAP.get(step.id) : undefined;
  return verb ? `${verb} ${plan.confirm}` : null;
};

export function PlanReview({
  plan,
  dryRun,
  busy,
  error,
  onExecute,
}: {
  plan: PlanT;
  dryRun: boolean;
  busy: boolean;
  error: string | null;
  onExecute: (confirmation: string, reclaimConfirmation: string | undefined) => void;
}) {
  const [typed, setTyped] = useState("");
  const [typedReclaim, setTypedReclaim] = useState("");
  const results = new Map((plan.execution?.steps ?? []).map((r) => [r.stepId, r]));
  const canExecute = plan.status === "planned";
  const button = oneTap(plan);
  const confirmation = button ? plan.confirm : typed;
  const ok =
    confirmationMatches(confirmation, plan.confirm) &&
    (!plan.reclaim || confirmationMatches(typedReclaim, plan.reclaim.confirm));
  const effectiveDry = plan.execution?.dryRun ?? dryRun;
  return (
    <article className="plan" aria-labelledby="plan-title">
      <header className="plan-head">
        <h1 id="plan-title">{plan.title}</h1>
        <Badge tone={PLAN_TONE[plan.status]}>
          {plan.status === "planned" && plan.execution?.dryRun
            ? "Practice run, nothing changed"
            : PLAN_LABEL[plan.status]}
        </Badge>
      </header>
      <p className="muted small">
        Planned <Time iso={plan.createdAt} />
        {plan.execution ? null : (
          <>
            , {plan.status === "expired" ? "expired" : "expires"} <Time iso={plan.expiresAt} />
          </>
        )}
      </p>
      <Progress plan={plan} />
      {effectiveDry ? (
        <p className="banner banner-info" role="note">
          <strong>Practice mode (dry-run).</strong> Nothing is sent. Executing shows the exact requests that would be
          sent.
        </p>
      ) : plan.execution ? null : (
        <p className="banner banner-bad" role="note">
          <strong>Live.</strong> Executing sends these requests for real.
        </p>
      )}
      {plan.warnings.length > 0 ? (
        <ul className="banner banner-warn" aria-label="Warnings">
          {plan.warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      ) : null}
      <h2>{plan.execution && !plan.execution.dryRun ? "Steps" : "What will happen"}</h2>
      <ol className="steps">
        {plan.steps.map((s, i) => {
          const r = results.get(s.id);
          const now = plan.live?.find((l) => l.stepId === s.id);
          const answer = JobAnswer.safeParse(r?.response);
          return (
            <li key={s.id} className="step">
              <div className="step-head">
                <span className="step-n" aria-hidden="true">
                  {i + 1}
                </span>
                <strong>{s.description}</strong>
                {r ? (
                  <Badge tone={STEP_TONE[r.status]}>{STEP_LABEL[r.status]}</Badge>
                ) : now ? (
                  <Badge tone={now.state === "waiting" ? "muted" : "info"}>{LIVE_LABEL[now.state]}</Badge>
                ) : unheard(plan, s.id) ? (
                  <Badge tone="warn">Unknown</Badge>
                ) : plan.status === "executing" || plan.status === "failed" ? (
                  <Badge tone="muted">Not started</Badge>
                ) : null}
              </div>
              {now?.state === "waiting" ? (
                <p className="muted small">
                  {now.waitsFor ? `Starts after "${now.waitsFor}"` : "Starts when another one is done"}
                </p>
              ) : now ? (
                <div>
                  <p className="muted small">
                    Started <Time iso={now.since} />
                    {now.log ? "" : now.state === "starting" ? ", waiting for the machine to pick it up" : ""}
                  </p>
                  {now.log ? <Log text={now.log} follow /> : null}
                </div>
              ) : null}
              <details>
                <summary>Technical details</summary>
                {s.request.kind === "http" ? (
                  <p className="mono small request">
                    <span className="method">{s.request.method}</span> {s.request.target}: {s.request.path}
                    {Object.keys(s.request.query).length ? `?${new URLSearchParams(s.request.query)}` : ""}{" "}
                    <span className="muted">({s.request.contentType})</span>
                  </p>
                ) : s.request.kind === "executor" ? (
                  <p className="mono small request">
                    <span className="method">EXECUTOR</span> {s.request.spec.kind}
                  </p>
                ) : (
                  <p className="mono small request">
                    <span className="method">VERIFY</span> GET {s.request.url}{" "}
                    <span className="muted">
                      ({s.request.attempts} tries, every {s.request.intervalSec}s)
                    </span>
                  </p>
                )}
                <pre className="mono small">{pretty(s.request)}</pre>
              </details>
              {s.preview !== undefined ? (
                <details>
                  <summary>Server-side preview</summary>
                  <pre className="mono small">{pretty(s.preview)}</pre>
                </details>
              ) : null}
              {r?.error && !answer.success ? (
                <p className="banner banner-bad" role="alert">
                  {r.error}
                </p>
              ) : null}
              {r?.response !== undefined ? (
                <details open={r.status === "failed"}>
                  <summary>{answer.success ? "Log" : "Result"}</summary>
                  {answer.success ? (
                    <Log text={answer.data.logTail} follow />
                  ) : (
                    <pre className="mono small">{pretty(r.response)}</pre>
                  )}
                </details>
              ) : null}
            </li>
          );
        })}
      </ol>
      {plan.execution?.dryRun ? (
        <p className="plan-end" role="status">
          Finished <Time iso={plan.execution.finishedAt} />.
        </p>
      ) : null}
      {plan.status === "dry-run-complete" ? (
        <p className="banner banner-info" role="note">
          That was practice: nothing was changed. Practice mode is a setting on the server that runs Overwatch
          (OVERWATCH_DRY_RUN=false in hub.env turns it off).
        </p>
      ) : null}
      {canExecute ? (
        <form
          className="confirm"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (ok) onExecute(confirmation, plan.reclaim ? typedReclaim : undefined);
          }}
        >
          {plan.reclaim ? (
            <fieldset className="reclaim">
              <legend>Reclaim of existing records</legend>
              <p>
                CT {plan.reclaim.ctid} ({plan.reclaim.ip}, formerly {plan.reclaim.oldHostname}) has leftover records
                that will be reused:
              </p>
              <ul>
                {plan.reclaim.records.map((r) => (
                  <li key={r.uuid}>
                    <span className="chip">{r.kind}</span> {r.label}
                  </li>
                ))}
              </ul>
              <label className="field">
                <span>
                  Type <code>{plan.reclaim.confirm}</code> to approve the reclaim
                </span>
                <input
                  value={typedReclaim}
                  onChange={(e) => setTypedReclaim(e.target.value)}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
              </label>
            </fieldset>
          ) : null}
          {button ? null : (
            <>
              <label className="field">
                <span>
                  Type <code>{plan.confirm}</code> to confirm
                </span>
                <input
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-describedby="confirm-hint"
                />
              </label>
              <p id="confirm-hint" className="muted small">
                {ok ? "Matches." : "The button stays disabled until the text matches exactly."}
              </p>
            </>
          )}
          <button type="submit" className={`btn ${effectiveDry ? "btn-primary" : "btn-danger"}`} disabled={!ok || busy}>
            {busy ? "Starting…" : `${button ?? "Execute"}${effectiveDry ? " (dry-run)" : ""}`}
          </button>
          {error ? (
            <p className="banner banner-bad" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      ) : null}
    </article>
  );
}

function PlanPanel({ id, dryRun }: { id: string; dryRun: boolean }) {
  const exec = useExecutePlan();
  const q = usePlan(id, exec.isPending);
  if (q.isPending) return <Loading label="Loading plan" />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <PlanReview
      plan={q.data}
      dryRun={dryRun}
      busy={exec.isPending || q.data.status === "executing"}
      error={exec.isError ? errorMessage(exec.error) : null}
      onExecute={(confirmation, reclaimConfirmation) =>
        exec.mutate({ planId: id, confirmation, ...(reclaimConfirmation ? { reclaimConfirmation } : {}) })
      }
    />
  );
}

// ---------- form ----------

// These start from what is on another page: a form of their own, or a list to pick from.
const ELSEWHERE: Record<string, string> = {
  "community-scripts.launch": "/homelab/new",
  "guest.update": "/homelab#updates",
  "pi.update": "/cluster#updates",
  "device.wake": "/homelab#wake",
  "proxmox.backup-job": "/homelab#backups",
};

// "vmid" -> "Guest ID", "deviceId" -> "Device id".
const fieldLabel = (name: string): string => {
  if (name === "vmid") return "Guest ID (VMID)";
  const words = name.replace(/([A-Z])/g, " $1").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

function ActionItem({ a, onOpen }: { a: Action; onOpen: () => void }) {
  const to = ELSEWHERE[a.id];
  const body = (
    <>
      <strong>{a.name}</strong>
      <span id={`d-${a.id}`} className="muted">
        {a.description}
      </span>
      {a.available ? null : <span className="small">Needs: {a.unavailableReason ?? "setup on the hub"}</span>}
    </>
  );
  return (
    <li>
      {to ? (
        <Link className="catalog-item" to={to}>
          {body}
        </Link>
      ) : (
        <button type="button" className="catalog-item" onClick={onOpen} aria-describedby={`d-${a.id}`}>
          {body}
        </button>
      )}
    </li>
  );
}

function ActionForm({
  action,
  initial,
  onPlanned,
}: {
  action: Action;
  initial: Record<string, string>;
  onPlanned: (id: string) => void;
}) {
  const variants = useMemo(() => parseFormSchema(action.inputSchema), [action.inputSchema]);
  const create = useCreatePlan();
  const [vi, setVi] = useState(() => {
    const idx =
      variants?.findIndex((v) =>
        Object.entries(v.properties).some(([k, p]) => p.const !== undefined && initial[k] === p.const),
      ) ?? -1;
    return Math.max(0, idx);
  });
  const [values, setValues] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const v of variants ?? [])
      for (const [k, p] of Object.entries(v.properties)) if (p.default !== undefined) out[k] = String(p.default);
    return { ...out, ...initial };
  });
  const [raw, setRaw] = useState("{}");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const variant: Variant | undefined = variants?.[vi];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!variant) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        setErrors({ raw: "Not valid JSON" });
        return;
      }
      create.mutate({ actionId: action.id, input: parsed }, { onSuccess: (p) => onPlanned(p.id) });
      return;
    }
    const built = buildInput(variant, values);
    setErrors(built.errors);
    if (Object.keys(built.errors).length === 0)
      create.mutate({ actionId: action.id, input: built.input }, { onSuccess: (p) => onPlanned(p.id) });
  };

  return (
    <form className="form" onSubmit={submit} noValidate>
      {variants && variants.length > 1 ? (
        <label className="field">
          <span>Operation</span>
          <select value={vi} onChange={(e) => setVi(Number(e.target.value))}>
            {variants.map((v, i) => (
              <option key={variantKey(v)} value={i}>
                {variantLabel(v)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {variant ? (
        Object.entries(variant.properties)
          .filter(([, p]) => p.const === undefined)
          .map(([name, p]) => {
            const req = variant.required.includes(name);
            const id = `f-${name}`;
            const err = errors[name];
            const label = (
              <span>
                {fieldLabel(name)}
                {req ? <span className="req"> (required)</span> : null}
                {p.type === "array" ? <span className="muted"> comma separated</span> : null}
              </span>
            );
            if (p.type === "boolean")
              return (
                <label key={name} className="check">
                  <input
                    type="checkbox"
                    checked={values[name] === "true"}
                    onChange={(e) => setValues({ ...values, [name]: String(e.target.checked) })}
                  />{" "}
                  {fieldLabel(name)}
                </label>
              );
            return (
              <label key={name} className="field" htmlFor={id}>
                {label}
                {p.enum ? (
                  <select
                    id={id}
                    value={values[name] ?? ""}
                    onChange={(e) => setValues({ ...values, [name]: e.target.value })}
                    aria-invalid={Boolean(err)}
                  >
                    {req ? null : <option value="">Default</option>}
                    {p.enum.map((o) => (
                      <option key={o} value={o}>
                        {o}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={id}
                    value={values[name] ?? ""}
                    inputMode={p.type === "integer" || p.type === "number" ? "numeric" : undefined}
                    onChange={(e) => setValues({ ...values, [name]: e.target.value })}
                    aria-invalid={Boolean(err)}
                    aria-describedby={err ? `${id}-err` : undefined}
                    autoComplete="off"
                    spellCheck={false}
                  />
                )}
                {err ? (
                  <span id={`${id}-err`} className="field-error" role="alert">
                    {err}
                  </span>
                ) : null}
              </label>
            );
          })
      ) : (
        <label className="field">
          <span>Input (JSON)</span>
          <textarea
            className="mono"
            rows={6}
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            aria-invalid={Boolean(errors["raw"])}
          />
          {errors["raw"] ? (
            <span className="field-error" role="alert">
              {errors["raw"]}
            </span>
          ) : null}
        </label>
      )}
      {create.isError ? (
        <p className="banner banner-bad" role="alert">
          {errorMessage(create.error)}
        </p>
      ) : null}
      <button type="submit" className="btn btn-primary" disabled={create.isPending}>
        {create.isPending ? "Planning…" : "Create plan"}
      </button>
    </form>
  );
}

// ---------- history + audit ----------

function History({ onOpen }: { onOpen: (id: string) => void }) {
  const q = usePlans();
  return (
    <Async q={q} label="Loading plans">
      {({ plans }) =>
        plans.length === 0 ? (
          <Empty title="No plans yet" />
        ) : (
          <table className="rtable">
            <thead>
              <tr>
                <th scope="col">Plan</th>
                <th scope="col">Status</th>
                <th scope="col">Created</th>
                <th scope="col">
                  <span className="sr-only">Open</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {plans.map((p) => (
                <tr key={p.id}>
                  <th scope="row" data-label="Plan">
                    {p.title}
                    <span className="muted small block mono">{p.actionId}</span>
                  </th>
                  <td data-label="Status">
                    <Badge tone={PLAN_TONE[p.status]}>
                      {p.execution?.dryRun && p.status === "succeeded" ? "dry-run done" : p.status}
                    </Badge>
                  </td>
                  <td data-label="Created">
                    <Time iso={p.createdAt} />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => onOpen(p.id)}
                      aria-label={`Open plan ${p.title}`}
                    >
                      Open
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      }
    </Async>
  );
}

function Audit() {
  const q = useAudit();
  return (
    <Async q={q} label="Loading audit log">
      {({ entries }) =>
        entries.length === 0 ? (
          <Empty title="Audit log is empty" />
        ) : (
          <table className="rtable">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Event</th>
                <th scope="col">Who</th>
                <th scope="col">Detail</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <td data-label="When">
                    <Time iso={e.at} />
                  </td>
                  <td data-label="Event">
                    <span className="chip">{e.kind}</span>
                    {e.dryRun === null ? null : (
                      <Badge tone={e.dryRun ? "info" : "bad"}>{e.dryRun ? "dry-run" : "live"}</Badge>
                    )}
                  </td>
                  <td data-label="Who">{e.actor}</td>
                  <td data-label="Detail">
                    {e.summary}
                    <details>
                      <summary>Payload</summary>
                      <pre className="mono small">{pretty(e.payload)}</pre>
                    </details>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      }
    </Async>
  );
}

// ---------- page ----------

const TABS = ["actions", "history", "audit"] as const;

const FromState = z.object({ from: z.string() });

/** One plan and nothing else: where you came from, what will happen, the confirmation. */
function PlanPage({ id }: { id: string }) {
  const actions = useActions();
  const { state } = useLocation();
  const from = safeAppPath(FromState.safeParse(state).data?.from) ?? "/actions?tab=history";
  return (
    <>
      <p className="crumbs">
        <Link to={from}>
          Back to{" "}
          {from.startsWith("/homelab/guests/")
            ? "the container"
            : ((from.startsWith("/actions") ? null : locate(from)?.page.label) ?? "all plans")}
        </Link>
      </p>
      <Async q={actions} label="Loading plan">
        {({ dryRun }) => <PlanPanel id={id} dryRun={dryRun} />}
      </Async>
    </>
  );
}

export function ActionsPage() {
  const [params, setParams] = useSearchParams();
  const actions = useActions();
  const tab = TABS.find((t) => t === params.get("tab")) ?? "actions";
  const planId = params.get("plan");
  const actionId = params.get("action");
  const update = (patch: Record<string, string | null>) => {
    const n = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) n.delete(k);
      else n.set(k, v);
    }
    setParams(n);
  };
  const initial = useMemo(
    () => Object.fromEntries([...params].filter(([k]) => !["action", "plan", "tab"].includes(k))),
    [params],
  );
  const elsewhere = actionId && !planId ? ELSEWHERE[actionId] : undefined;
  if (elsewhere) return <Navigate to={elsewhere} replace />;
  if (planId && tab === "actions") return <PlanPage id={planId} />;
  let body: ReactNode;
  if (tab === "history") body = <History onOpen={(id) => update({ tab: null, plan: id })} />;
  else if (tab === "audit") body = <Audit />;
  else
    body = (
      <Async q={actions} label="Loading actions">
        {({ actions: list, dryRun }) => {
          const current = list.find((a) => a.id === actionId);
          return (
            <>
              {dryRun ? (
                <p className="banner banner-info" role="note">
                  <strong>Practice mode (dry-run) is on.</strong> Actions show what they would do; nothing is sent.
                </p>
              ) : (
                <p className="banner banner-bad" role="note">
                  <strong>Live mode.</strong> Executed plans change real systems.
                </p>
              )}
              {current ? (
                <>
                  <p>
                    <button type="button" className="linkish" onClick={() => setParams({})}>
                      All actions
                    </button>
                  </p>
                  <Section title={current.name}>
                    <p className="muted">{current.description}</p>
                    {current.available ? (
                      <ActionForm
                        key={current.id}
                        action={current}
                        initial={initial}
                        onPlanned={(id) => update({ plan: id })}
                      />
                    ) : (
                      <Empty title="Not available">{current.unavailableReason}</Empty>
                    )}
                  </Section>
                </>
              ) : (
                <>
                  <ul className="catalog">
                    {list
                      .filter((a) => a.available)
                      .map((a) => (
                        <ActionItem key={a.id} a={a} onOpen={() => setParams({ action: a.id })} />
                      ))}
                  </ul>
                  {list.some((a) => !a.available) ? (
                    <details className="drill">
                      <summary>Not set up ({list.filter((a) => !a.available).length})</summary>
                      <ul className="catalog">
                        {list
                          .filter((a) => !a.available)
                          .map((a) => (
                            <ActionItem key={a.id} a={a} onOpen={() => setParams({ action: a.id })} />
                          ))}
                      </ul>
                    </details>
                  ) : null}
                </>
              )}
            </>
          );
        }}
      </Async>
    );
  return (
    <>
      <PageHeader title="Actions" />
      <div className="seg" role="group" aria-label="Actions section">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={tab === t}
            onClick={() => setParams(t === "actions" ? {} : { tab: t })}
          >
            {t === "actions" ? "Start one" : t === "history" ? "Earlier plans" : "Audit log"}
          </button>
        ))}
      </div>
      <div className="stack">{body}</div>
    </>
  );
}
