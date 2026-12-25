import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { z } from "zod";
import type { GuestUpdateView, Plan } from "@overwatch/protocol";
import { errorMessage } from "./api.ts";
import { useProxmoxData } from "./integrations.ts";
import { coverAll, when } from "./pages/Backups.tsx";
import { useCreatePlan, useExecutePlan, useHomelab, useOverview, usePlan, usePlans } from "./queries.ts";
import { useToast } from "./toast.tsx";
import { Loading, Time } from "./ui.tsx";

/** The newest real run of an action. Of several that were started, the oldest: the others may wait for it. */
export function lastRun(plans: Plan[], is: (p: Plan) => boolean): Plan | undefined {
  const runs = plans.filter((p) => is(p) && p.execution && !p.execution.dryRun);
  return runs.findLast((p) => p.status === "executing") ?? runs[0];
}
const LAST_RUN_MS = 86_400_000;

/** Runs that failed today with a step that no run did after that. */
export function notDoneSince(plans: Plan[]): Plan[] {
  const result = (p: Plan, stepId: string) => p.execution?.steps.find((r) => r.stepId === stepId);
  return plans.filter((p) => {
    const end = p.execution?.finishedAt;
    if (p.status !== "failed" || !recent(end)) return false;
    return p.steps.some((s) => {
      const r = result(p, s.id);
      if (r?.status === "ok") return false;
      const failedAt = Date.parse(r?.finishedAt ?? end);
      const doneLater = (n: Plan) =>
        n.steps.some((x) => {
          const done = result(n, x.id);
          const same = JSON.stringify(x.request) === JSON.stringify(s.request);
          return same && done?.status === "ok" && Date.parse(done.finishedAt ?? "") > failedAt;
        });
      return !plans.some(doneLater);
    });
  });
}

type Fix = {
  /** On the row, in the question and on the button that starts it. */
  verb: string;
  ask: string;
  go: string;
  says: string;
  actionId: string;
  input: Record<string, unknown>;
  /** Which runs of the action did this, and not something else. */
  same: z.ZodType;
  /** The page to do it by hand, or for some of them only. */
  page: { to: string; label: string };
  running: string;
  /** When it was solved, while the row does not know yet: it was read before that. */
  doneAt: string | null;
};

export const FIXABLE = new Set(["homelab:app-updates", "backups-no-enabled-job"]);

const APP_RUN = z.object({ scope: z.literal("app") });
const SWITCH_ON = z.object({ enable: z.literal(true) });
const recent = (iso: string | null | undefined): iso is string =>
  Boolean(iso) && Date.now() - Date.parse(iso ?? "") < LAST_RUN_MS;

/** When this app was updated from here after its last check. The check runs once an hour, per machine. */
function updatedAt(g: GuestUpdateView, plans: Plan[]): string | null {
  const steps = plans
    .filter((p) => p.actionId === "guest.update" && APP_RUN.safeParse(p.input).success && !p.execution?.dryRun)
    .flatMap((p) => p.execution?.steps ?? []);
  const step = steps.find(
    (s) =>
      s.stepId === `update-${g.vmid}` &&
      s.status === "ok" &&
      recent(s.finishedAt) &&
      Date.parse(s.finishedAt) > Date.parse(g.checkedAt),
  );
  return step?.finishedAt ?? null;
}

/** The one action that solves an item. Null while its data loads, or when no single action can. */
function useFix(id: string, plans: Plan[]): Fix | null {
  const lab = useHomelab().data;
  const pve = useProxmoxData();
  if (id === "homelab:app-updates") {
    const waiting = lab?.updates.guests.filter((g) => g.appUpdate) ?? [];
    const left = waiting.filter((g) => updatedAt(g, plans) === null);
    const apps = left.length > 0 ? left : waiting;
    const [first] = apps;
    if (!first) return null;
    const what = apps.length === 1 ? first.name : `${apps.length} apps`;
    return {
      verb: "Update",
      ask: `Update ${what}?`,
      go: `Update ${what}`,
      says: `${apps.map((g) => `${g.name} to ${g.latest?.version ?? "the latest version"}`).join(", ")}. A snapshot is made first.`,
      actionId: "guest.update",
      input: { vmids: apps.map((g) => g.vmid), scope: "app" },
      same: APP_RUN,
      page: { to: "/homelab#updates", label: "Choose which ones" },
      running: "Updating",
      doneAt:
        left.length > 0
          ? null
          : (waiting
              .flatMap((g) => updatedAt(g, plans) ?? [])
              .toSorted()
              .at(-1) ?? null),
    };
  }
  const plan = pve.data?.backups ? coverAll(pve.data.backups.jobs, pve.data.guests) : null;
  if (id !== "backups-no-enabled-job" || !plan) return null;
  const added = pve.data?.guests.filter((g) => plan.add.includes(g.vmid)).map((g) => g.name) ?? [];
  const run = lastRun(plans, (p) => p.actionId === "proxmox.backup-job" && SWITCH_ON.safeParse(p.input).success);
  const ended = run?.status === "succeeded" ? run.execution?.finishedAt : null;
  // A failed poll keeps the old reading, whatever its time says.
  const readAt = pve.status?.status === "ok" ? pve.status.lastPollAt : null;
  return {
    verb: "Switch on",
    ask: "Switch backups on?",
    go: "Switch backups on",
    says: [
      `Proxmox then backs up ${plan.job.vmids.length + plan.add.length} containers and VMs ${when(plan.job.schedule)}, to ${plan.job.storage ?? "its default storage"}.`,
      added.length > 0 ? `New in that backup: ${added.join(", ")}.` : null,
      plan.vmsLeft.length > 0 ? `Not in it: ${plan.vmsLeft.join(", ")} (VMs, add them in Proxmox).` : null,
    ]
      .filter((x) => x !== null)
      .join(" "),
    actionId: "proxmox.backup-job",
    input: { jobId: plan.job.id, enable: true, addVmids: plan.add },
    same: SWITCH_ON,
    page: { to: "/homelab#backups", label: "Backups" },
    running: "Switching backups on",
    doneAt: recent(ended) && (readAt === null || Date.parse(ended) > Date.parse(readAt)) ? ended : null,
  };
}

/** The question, with what the hub says would happen. Nothing runs before the button in it. */
function Ask({ fix, close, start }: { fix: Fix; close: () => void; start: (p: Plan) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const create = useCreatePlan();
  const dryRun = useOverview().data?.dryRun ?? true;
  const { mutate } = create;
  // The question is about what was on the row when it was tapped: a live update must not change it underneath.
  const [asked] = useState(fix);
  useEffect(() => {
    dialog.current?.showModal();
    mutate({ actionId: asked.actionId, input: asked.input });
  }, [mutate, asked]);
  const plan = create.data;
  return (
    <dialog
      ref={dialog}
      className="ask"
      aria-labelledby="ask-t"
      onClose={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) dialog.current?.close();
      }}
    >
      <div className="ask-in">
        <h2 id="ask-t">{asked.ask}</h2>
        <p>{asked.says}</p>
        {create.isError ? (
          <p className="banner banner-bad" role="alert">
            {errorMessage(create.error)}
          </p>
        ) : plan ? (
          plan.warnings.length > 0 ? (
            <ul className="banner banner-warn" aria-label="Good to know" tabIndex={0}>
              {plan.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : null
        ) : (
          <Loading label="Checking what would happen" />
        )}
        {dryRun ? <p className="muted small">Practice mode: nothing is changed.</p> : null}
        <div className="ask-do">
          {create.isError ? null : (
            <button type="button" className="btn btn-primary" disabled={!plan} onClick={() => plan && start(plan)}>
              {asked.go}
              {dryRun ? " (practice)" : ""}
            </button>
          )}
          <button type="button" className="btn" onClick={() => dialog.current?.close()}>
            Not now
          </button>
        </div>
        <p className="small ask-more">
          <Link to={asked.page.to}>{asked.page.label}</Link>
          {plan ? <Link to={`/actions?plan=${plan.id}`}>Every step</Link> : null}
        </p>
      </div>
    </dialog>
  );
}

/** A row of the attention list that can be solved on the spot. `row` is its link, with `now` in place of its detail. */
export function FixRow({ id, row }: { id: string; row: (now: ReactNode, linkOnly?: boolean) => ReactNode }) {
  const plans = usePlans().data?.plans ?? [];
  const fix = useFix(id, plans);
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const exec = useExecutePlan();
  const last = fix
    ? lastRun(plans, (p) => p.actionId === fix.actionId && fix.same.safeParse(p.input).success)
    : undefined;
  const runningId = last?.status === "executing" ? last.id : exec.isPending ? exec.variables.planId : null;
  const run = usePlan(runningId, exec.isPending).data;
  // Started from another tab, or solved meanwhile: this question is answered, and must not come back later.
  if (asking && (runningId || !fix || fix.doneAt)) setAsking(false);
  if (!fix) return row(null, true);

  if (runningId) {
    const total = run?.steps.length ?? 0;
    const done = run?.execution?.steps.length ?? 0;
    const step = total > 1 ? `, ${done} of ${total} done` : "";
    const states = run?.live?.map((l) => l.state) ?? [];
    const waits = run?.live?.find((l) => l.waitsFor)?.waitsFor;
    return (
      <div className="fix-row">
        {row(
          <span role="status">
            {states.length > 0 && states.every((s) => s === "waiting")
              ? `Waits for ${waits ? `"${waits}"` : "another run"}`
              : states.includes("starting") && !states.includes("running")
                ? `Waiting for the machine to pick it up${step}`
                : `${fix.running}${step}`}
          </span>,
        )}
        <Link className="btn" to={`/actions?plan=${runningId}`}>
          Progress
        </Link>
      </div>
    );
  }
  if (fix.doneAt)
    return (
      <div className="fix-row">
        {row(
          <>
            Done <Time iso={fix.doneAt} />. This row goes when Overwatch has looked again.
          </>,
        )}
      </div>
    );
  const failed =
    fix.actionId === "guest.update"
      ? notDoneSince(plans.filter((p) => p.actionId === fix.actionId && fix.same.safeParse(p.input).success))[0]
      : last?.status === "failed" && recent(last.execution?.finishedAt)
        ? last
        : undefined;
  // The answer can get lost while the hub runs the plan: then the plan says how it went.
  const refused = exec.isError && !plans.some((p) => p.id === exec.variables.planId && p.execution);
  return (
    <div className="fix-row">
      {row(
        refused ? (
          <span role="alert">Not started. {errorMessage(exec.error)}</span>
        ) : failed ? (
          <>
            The last try failed <Time iso={failed.execution?.finishedAt ?? null} />.
          </>
        ) : null,
      )}
      {failed ? (
        <Link className="btn" to={`/actions?plan=${failed.id}`}>
          See why
        </Link>
      ) : null}
      <button
        type="button"
        className="btn btn-primary"
        aria-haspopup="dialog"
        onClick={() => {
          exec.reset();
          setAsking(true);
        }}
      >
        {fix.verb}
      </button>
      {asking ? (
        <Ask
          fix={fix}
          close={() => setAsking(false)}
          start={(p) => {
            setAsking(false);
            exec.mutate(
              { planId: p.id, confirmation: p.confirm },
              {
                onSuccess: (r) => {
                  if (r.dryRun) toast("That was practice: nothing was changed.");
                },
              },
            );
          }}
        />
      ) : null}
    </div>
  );
}
