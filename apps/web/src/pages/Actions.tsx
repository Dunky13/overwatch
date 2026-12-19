import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import type { z } from "zod";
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
import { useActions, useAudit, useCatalog, useCreatePlan, useExecutePlan, usePlan, usePlans } from "../queries.ts";
import { Kpi, KpiRow } from "../kpi.tsx";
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
  "dry-run-complete": "Dry-run complete",
};
const STEP_TONE: Record<StepResultT["status"], Tone> = {
  ok: "ok",
  failed: "bad",
  skipped: "muted",
  "would-send": "info",
};

const pretty = (v: unknown): string => JSON.stringify(v, null, 2);

// ---------- plan review ----------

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
  const ok =
    confirmationMatches(typed, plan.confirm) &&
    (!plan.reclaim || confirmationMatches(typedReclaim, plan.reclaim.confirm));
  const effectiveDry = plan.execution?.dryRun ?? dryRun;
  return (
    <article className="plan" aria-labelledby="plan-title">
      <header className="plan-head">
        <h2 id="plan-title">{plan.title}</h2>
        <Badge tone={PLAN_TONE[plan.status]}>
          {plan.status === "planned" && plan.execution?.dryRun ? "Dry-run executed" : PLAN_LABEL[plan.status]}
        </Badge>
      </header>
      <p className="muted small">
        Planned <Time iso={plan.createdAt} />, {plan.status === "expired" ? "expired" : "expires"}{" "}
        <Time iso={plan.expiresAt} />
      </p>
      {effectiveDry ? (
        <p className="banner banner-info" role="note">
          <strong>Dry-run.</strong> Nothing is sent. Executing shows the exact requests that would be sent.
        </p>
      ) : (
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
      <h3>Steps ({plan.steps.length})</h3>
      <ol className="steps">
        {plan.steps.map((s, i) => {
          const r = results.get(s.id);
          return (
            <li key={s.id} className="step">
              <div className="step-head">
                <span className="step-n" aria-hidden="true">
                  {i + 1}
                </span>
                <strong>{s.description}</strong>
                {r ? (
                  <Badge tone={STEP_TONE[r.status]}>{r.status === "would-send" ? "Would send" : r.status}</Badge>
                ) : null}
              </div>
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
              <details>
                <summary>Exact request</summary>
                <pre className="mono small">{pretty(s.request)}</pre>
              </details>
              {s.preview !== undefined ? (
                <details>
                  <summary>Server-side preview</summary>
                  <pre className="mono small">{pretty(s.preview)}</pre>
                </details>
              ) : null}
              {r?.error ? (
                <p className="banner banner-bad" role="alert">
                  {r.error}
                </p>
              ) : null}
              {r?.response !== undefined ? (
                <details open={r.status === "failed"}>
                  <summary>Result</summary>
                  <pre className="mono small">{pretty(r.response)}</pre>
                </details>
              ) : null}
            </li>
          );
        })}
      </ol>
      {plan.execution ? (
        <p className="muted small" role="status">
          {plan.execution.status === "running" ? (
            "Running, updating live."
          ) : (
            <>
              Finished <Time iso={plan.execution.finishedAt} />.
            </>
          )}
        </p>
      ) : null}
      {plan.status === "dry-run-complete" ? (
        <p className="banner banner-info" role="note">
          Dry-run complete. Make a new plan to run it for real.
        </p>
      ) : null}
      {canExecute ? (
        <form
          className="confirm"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (ok) onExecute(typed, plan.reclaim ? typedReclaim : undefined);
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
                  spellCheck={false}
                />
              </label>
            </fieldset>
          ) : null}
          <label className="field">
            <span>
              Type <code>{plan.confirm}</code> to confirm
            </span>
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              aria-describedby="confirm-hint"
            />
          </label>
          <p id="confirm-hint" className="muted small">
            {ok ? "Matches." : "The button stays disabled until the text matches exactly."}
          </p>
          <button type="submit" className={`btn ${effectiveDry ? "btn-primary" : "btn-danger"}`} disabled={!ok || busy}>
            {busy ? "Executing…" : effectiveDry ? "Execute (dry-run)" : "Execute"}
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
  const q = usePlan(id);
  const exec = useExecutePlan();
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
  const catalog = useCatalog(action.id === "community-scripts.launch");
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
                {name}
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
                  {name}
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
                    list={name === "app" && catalog.data ? "catalog-apps" : undefined}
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
      {catalog.data ? (
        <datalist id="catalog-apps">
          {catalog.data.apps.map((a) => (
            <option key={a.slug} value={a.slug}>
              {a.name}
            </option>
          ))}
        </datalist>
      ) : null}
      {catalog.isError && action.id === "community-scripts.launch" ? (
        <p className="muted small">App catalog unavailable: {catalog.error.message}. Type the slug.</p>
      ) : null}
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

function ActionKpis() {
  const actions = useActions();
  const plans = usePlans();
  const list = actions.data?.actions ?? [];
  const pending = plans.data?.plans.filter((p) => p.status === "planned").length ?? 0;
  return (
    <KpiRow label="Actions summary">
      <Kpi
        icon="bolt"
        label="Available"
        value={actions.data ? list.filter((x) => x.available).length : "—"}
        unit={actions.data ? `/ ${list.length}` : undefined}
      />
      <Kpi icon="list" label="Open plans" value={plans.data ? pending : "—"} caption="planned, not executed" />
      <Kpi
        icon="alert"
        label="Mode"
        value={actions.data ? (actions.data.dryRun ? "Dry-run" : "Live") : "—"}
        caption={actions.data?.dryRun ? "requests are only shown" : "changes real systems"}
        tone={actions.data && !actions.data.dryRun ? "bad" : undefined}
      />
    </KpiRow>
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
                  <strong>Dry-run is on.</strong> Plans can be executed, but requests are only shown, never sent.
                </p>
              ) : (
                <p className="banner banner-bad" role="note">
                  <strong>Live mode.</strong> Executed plans change real systems.
                </p>
              )}
              {planId ? (
                <>
                  <p>
                    <button type="button" className="linkish" onClick={() => update({ plan: null })}>
                      Back to actions
                    </button>
                  </p>
                  <PlanPanel id={planId} dryRun={dryRun} />
                </>
              ) : current ? (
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
                <ul className="catalog">
                  {list.map((a) => (
                    <li key={a.id}>
                      <button
                        type="button"
                        className="catalog-item"
                        onClick={() => setParams({ action: a.id })}
                        disabled={false}
                        aria-describedby={`d-${a.id}`}
                      >
                        <strong>{a.name}</strong>
                        <span id={`d-${a.id}`} className="muted">
                          {a.description}
                        </span>
                        {a.available ? (
                          <Badge tone="ok">Ready</Badge>
                        ) : (
                          <Badge tone="muted">{a.unavailableReason ?? "Unavailable"}</Badge>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          );
        }}
      </Async>
    );
  return (
    <>
      <PageHeader title="Actions" />
      <ActionKpis />
      <div className="seg" role="group" aria-label="Actions section">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={tab === t}
            onClick={() => setParams(t === "actions" ? {} : { tab: t })}
          >
            {t === "actions" ? "Run" : t === "history" ? "Plans" : "Audit log"}
          </button>
        ))}
      </div>
      <div className="stack">{body}</div>
    </>
  );
}
