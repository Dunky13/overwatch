import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { z } from "zod";
import { jobCancelled, type QueueList } from "@overwatch/protocol";
import { identity } from "../identity.tsx";
import { HostLink, OnlyHost, ProjectLink, useLinkedRow } from "../links.tsx";
import { projectName } from "../threadStats.ts";
import { bytes, duration } from "../format.ts";
import { Kpi, KpiRow, SegMeter } from "../kpi.tsx";
import { useQueue } from "../queries.ts";
import { jobKind, laneEntries, layoutRibbons, moveTo, ribbons, type JobKind } from "../queueModel.ts";
import { Async, Empty, PageHeader, Section, Time } from "../ui.tsx";

const PITCH = 52;
// A held lease or paused job occupies a slot but is not running. An ended lease shows agent-heavy's
// own reason ("Dropped (owner exited)"), so a lost place in a lane is visible.
const stateLabel = (j: Pick<QueueJob, "state" | "exitCode" | "kind" | "phase">, k: JobKind) =>
  j.state === "held"
    ? "Held"
    : j.state === "paused"
      ? "Paused"
      : jobCancelled(j.state, j.exitCode)
        ? "Cancelled"
        : j.kind === "lease" && k === "done" && j.phase
          ? j.phase
          : KIND_LABEL[k];
const KIND_LABEL: Record<JobKind, string> = {
  running: "Running",
  waiting: "Waiting",
  failed: "Failed",
  done: "Done",
};

type QueueJob = z.infer<typeof QueueList>["jobs"][number];
type QueueLane = z.infer<typeof QueueList>["lanes"][number];

const reorderLink = (l: QueueLane, order: number[]) =>
  `/actions?${new URLSearchParams({ action: "queue.reorder", host: l.hostId, lane: l.name, order: order.join(",") })}`;

type Act = "top" | "up" | "down";
// After a move the pressed control may be disabled (the entry reached an end): fall back to the nearest enabled one.
const FOCUS_ORDER: Record<Act, Act[]> = { top: ["down", "up"], up: ["up", "down", "top"], down: ["down", "up", "top"] };

// One agent-heavy lane: what holds its slots, then the waiting entries in queue order. "Reorder" edits a local
// copy of the waiting order; "Apply order" hands it to the queue.reorder plan (confirm, then execute).
function LaneSection({ lane, jobs, multiHost }: { lane: QueueLane; jobs: QueueJob[]; multiHost: boolean }) {
  const { active, waiting } = laneEntries(jobs, lane.hostId, lane.name);
  const movable = waiting.filter((j) => j.canReorder === true);
  const original = movable.map((j) => j.id);
  const [draft, setDraft] = useState<number[] | null>(null);
  const [announce, setAnnounce] = useState("");
  const listRef = useRef<HTMLUListElement>(null);
  const reorderRef = useRef<HTMLButtonElement>(null);
  // What to focus once the DOM reflects the edit: a moved entry's control, the first control, or Reorder.
  const focusNext = useRef<{ id: number; act: Act } | "first" | "reorder" | null>(null);
  // Ids no longer waiting (the queue moved on while editing) drop out; new ones join at the end.
  const order = draft
    ? [...draft.filter((id) => original.includes(id)), ...original.filter((id) => !draft.includes(id))]
    : original;
  const byId = new Map(movable.map((j) => [j.id, j]));
  const shown = draft
    ? [...order.flatMap((id) => byId.get(id) ?? []), ...waiting.filter((j) => j.canReorder !== true)]
    : waiting;
  const changed = order.some((id, i) => id !== original[i]);
  const title = multiHost ? `${lane.label} on ${lane.hostName}` : lane.label;
  const canMove = lane.canMove === true;
  const move = (j: QueueJob, act: Act, to: number) => {
    setDraft(moveTo(order, j.id, to));
    setAnnounce(`${j.title ?? `Job ${j.id}`} moved to position ${to + 1} of ${order.length}`);
    focusNext.current = { id: j.id, act };
  };
  useEffect(() => {
    const f = focusNext.current;
    focusNext.current = null;
    if (!f) return;
    if (f === "reorder") return reorderRef.current?.focus();
    const items = listRef.current?.querySelectorAll<HTMLLIElement>("li[data-movable]");
    if (f === "first") return items?.[0]?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const li = [...(items ?? [])].find((el) => el.dataset.jobId === String(f.id));
    for (const a of FOCUS_ORDER[f.act]) {
      const btn = li?.querySelector<HTMLButtonElement>(`button[data-act="${a}"]:not(:disabled)`);
      if (btn) return btn.focus();
    }
  }, [draft]);
  const entry = (j: QueueJob, i: number | null) => {
    const name = j.title ?? `Job ${j.id}`;
    const lease = j.kind === "lease";
    const editable = draft !== null && i !== null && j.canReorder === true;
    return (
      <li
        key={j.id}
        className="row job-row lane-row"
        title={[j.project, j.branch, j.phase].filter(Boolean).join(" @ ")}
        data-movable={editable ? "" : undefined}
        data-job-id={j.id}
      >
        <span className={`dot dot-${jobKind(j.state, j.exitCode)}`} aria-hidden="true" />
        <span className="row-main">
          <strong>{name}</strong>
          <span className="muted small">
            <ProjectLink hostId={j.hostId} project={j.project}>
              {lease && !j.project ? `${lane.label} lease` : projectName(j.project)}
            </ProjectLink>
            {j.branch ? ` @ ${j.branch}` : ""} on <HostLink name={j.hostName}>{j.hostName}</HostLink>
          </span>
        </span>
        <span className="row-state muted small">
          {i === null ? (
            <>
              {lease ? "Held since " : j.state === "paused" ? "Paused since " : "Running since "}
              <Time iso={j.startedAt ?? j.submittedAt} />
            </>
          ) : (
            <>
              #{i + 1}, {j.state} <Time iso={j.submittedAt} />
            </>
          )}
        </span>
        {editable ? (
          <span className="btn-row lane-move">
            <button
              type="button"
              className="btn btn-quiet"
              data-act="top"
              disabled={i === 0}
              aria-label={`Move ${name} to top`}
              onClick={() => move(j, "top", 0)}
            >
              Top
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              data-act="up"
              disabled={i === 0}
              aria-label={`Move ${name} up`}
              onClick={() => move(j, "up", i - 1)}
            >
              Up
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              data-act="down"
              disabled={i >= order.length - 1}
              aria-label={`Move ${name} down`}
              onClick={() => move(j, "down", i + 1)}
            >
              Down
            </button>
          </span>
        ) : null}
      </li>
    );
  };
  return (
    <Section
      title={title}
      aside={
        draft ? (
          <span className="btn-row" key="editing">
            {changed ? (
              <Link key="apply" className="btn btn-primary" to={reorderLink(lane, order)}>
                Apply order
              </Link>
            ) : (
              <button key="apply-off" type="button" className="btn btn-primary" disabled>
                Apply order
              </button>
            )}
            <button
              key="cancel"
              type="button"
              className="btn"
              onClick={() => {
                focusNext.current = "reorder";
                setAnnounce("");
                setDraft(null);
              }}
            >
              Cancel
            </button>
          </span>
        ) : (
          <span className="btn-row" key="viewing">
            <span className="muted small">
              {lane.concurrency === undefined
                ? `${lane.running + lane.held} in use`
                : `${lane.running + lane.held} of ${lane.concurrency} in use`}
              , {lane.waiting} waiting
            </span>
            {waiting.length >= 2 && !canMove ? (
              <span className="muted small">
                {lane.canMove === false
                  ? "The installed agent-heavy is too old to reorder."
                  : "Update overwatchd on this machine to reorder."}
              </span>
            ) : null}
            <button
              key="reorder"
              ref={reorderRef}
              type="button"
              className="btn"
              disabled={movable.length < 2 || !canMove}
              onClick={() => {
                focusNext.current = "first";
                setDraft(original);
              }}
            >
              Reorder
            </button>
          </span>
        )
      }
    >
      <p role="status" aria-live="polite" className="sr-only">
        {announce}
      </p>
      {active.length + waiting.length === 0 ? (
        <p className="muted small">Nothing in {lane.label}.</p>
      ) : (
        <ul className="rows" aria-label={`${title} entries`} ref={listRef}>
          {active.map((j) => entry(j, null))}
          {shown.map((j, i) => entry(j, i))}
        </ul>
      )}
    </Section>
  );
}

export function QueuePage() {
  const q = useQueue();
  const [filter, setFilter] = useState<"all" | JobKind>("all");
  // `<hostId>:<id>`, from Home and Recent work.
  const linked = useLinkedRow("job");
  const [params] = useSearchParams();
  const host = params.get("host");
  const jobs = (q.data?.jobs ?? []).filter((j) => host === null || j.hostId === host);
  const lanes = (q.data?.lanes ?? []).filter((l) => host === null || l.hostId === host);
  const model = useMemo(() => {
    const rs = ribbons(jobs);
    const projects = [...new Set(rs.map((r) => r.project))];
    const hosts = [...new Set(rs.map((r) => r.host))];
    return {
      rs,
      projects,
      hosts,
      layout: layoutRibbons(rs, projects, hosts, PITCH),
    };
  }, [q.data, host]);
  const kinds = jobs.map((j) => jobKind(j.state, j.exitCode));
  const count = (k: JobKind) => kinds.filter((x) => x === k).length;
  // KPIs cover command jobs only, like the Overview: leases (held or waiting) are counted by their lane headers.
  const commands = jobs.filter((j) => j.kind !== "lease");
  const cmdCount = (k: JobKind) => commands.filter((j) => jobKind(j.state, j.exitCode) === k).length;
  // Running means state "running", as in the Overview and the metrics (a paused job is not running).
  const runningCmds = commands.filter((j) => j.state === "running");
  const laneLabel = (j: QueueJob) =>
    lanes.find((l) => l.hostId === j.hostId && l.name === (j.lane ?? "default"))?.label ?? j.lane ?? "Queue";
  const day = Date.now() - 24 * 3600_000;
  const failed24 = jobs.filter(
    (j, i) => kinds[i] === "failed" && (!j.finishedAt || Date.parse(j.finishedAt) > day),
  ).length;
  const hostsBusy = new Set(runningCmds.map((j) => j.hostName)).size;
  const hostsAll = new Set(jobs.map((j) => j.hostName)).size;
  // A number at the top opens its jobs. The list also holds leases and older failures: then the number says so.
  const list = (k: JobKind, n: number, caption?: string) => ({
    caption: caption ?? (count(k) > n ? `${count(k)} in the list` : undefined),
    onPress: () => {
      setFilter(k);
      document.getElementById("jobs")?.scrollIntoView({ block: "start" });
    },
  });
  const height = Math.max(model.projects.length, model.hosts.length, 1) * PITCH;
  const shown = jobs.filter((_, i) => filter === "all" || kinds[i] === filter);
  return (
    <>
      <PageHeader title="Agent queue" />
      <OnlyHost id={host} all="/queue" />
      <Async q={q} label="Loading queue">
        {() => (
          <>
            <KpiRow label="Queue summary">
              <Kpi
                icon="bolt"
                label="Running"
                {...list("running", runningCmds.length)}
                value={runningCmds.length}
                glyph={
                  <SegMeter
                    lit={runningCmds.length}
                    total={Math.max(commands.length, 1)}
                    label={`${runningCmds.length} of ${commands.length} jobs running`}
                  />
                }
              />
              <Kpi
                {...list("waiting", cmdCount("waiting"), "agent jobs waiting")}
                icon="list"
                label="Queued"
                value={cmdCount("waiting")}
              />
              <Kpi
                {...list("failed", failed24)}
                icon="alert"
                label="Failed 24 h"
                value={failed24}
                tone={failed24 ? "warn" : undefined}
              />
              <Kpi
                icon="host"
                label="Machines busy"
                to="#flow"
                value={hostsBusy}
                unit={`/ ${hostsAll}`}
                glyph={
                  <SegMeter
                    lit={hostsBusy}
                    total={Math.max(hostsAll, 1)}
                    label={`${hostsBusy} of ${hostsAll} machines busy`}
                  />
                }
              />
            </KpiRow>
            {lanes.map((l) => (
              <LaneSection
                key={`${l.hostId}:${l.name}`}
                lane={l}
                jobs={jobs}
                multiHost={new Set(lanes.map((x) => x.hostId)).size > 1}
              />
            ))}
            <section className="hero" id="flow" aria-labelledby="flow-t">
              <div className="hero-head">
                <h2 id="flow-t">Which project works where</h2>
                <ul className="flow-legend small muted">
                  <li>
                    <svg width="28" height="8" aria-hidden="true">
                      <line x1="0" x2="28" y1="4" y2="4" stroke="currentColor" strokeWidth="2.5" />
                    </svg>{" "}
                    Running
                  </li>
                  <li>
                    <svg width="28" height="8" aria-hidden="true">
                      <line
                        x1="0"
                        x2="28"
                        y1="4"
                        y2="4"
                        stroke="currentColor"
                        strokeWidth="2.5"
                        strokeDasharray="3 3"
                      />
                    </svg>{" "}
                    Waiting
                  </li>
                </ul>
              </div>
              {model.rs.length === 0 ? (
                <Empty title="Nothing running or queued">
                  Jobs from agent-heavy show up here as ribbons from a project to the machine working on it.
                </Empty>
              ) : (
                <div className="flow" style={{ height }}>
                  <ul className="flow-col">
                    {model.projects.map((p) => (
                      <li key={p} style={{ height: PITCH }} title={p}>
                        <span className="node">
                          <strong>
                            <ProjectLink hostId={null} project={p}>
                              {projectName(p)}
                            </ProjectLink>
                          </strong>
                          <span className="muted small">
                            {model.rs
                              .filter((r) => r.project === p && r.kind === "running")
                              .reduce((a, r) => a + r.count, 0)}{" "}
                            running,{" "}
                            {model.rs
                              .filter((r) => r.project === p && r.kind === "waiting")
                              .reduce((a, r) => a + r.count, 0)}{" "}
                            waiting
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                  <svg
                    className="flow-svg"
                    style={{ height }}
                    viewBox={`0 0 100 ${height}`}
                    preserveAspectRatio="none"
                    role="img"
                    aria-label={`${model.rs.length} flows from ${model.projects.length} projects to ${model.hosts.length} hosts`}
                  >
                    {model.layout.map((l) => (
                      <path
                        key={`${l.ribbon.project}-${l.ribbon.host}-${l.ribbon.kind}`}
                        d={l.path}
                        fill="none"
                        stroke={identity(l.ribbon.host).color}
                        strokeWidth={l.width}
                        strokeOpacity={l.ribbon.kind === "running" ? 0.85 : 0.55}
                        strokeDasharray={l.ribbon.kind === "waiting" ? "5 5" : undefined}
                        vectorEffect="non-scaling-stroke"
                        strokeLinecap="round"
                      >
                        <title>{`${l.ribbon.project} to ${l.ribbon.host}: ${l.ribbon.count} ${l.ribbon.kind}`}</title>
                      </path>
                    ))}
                  </svg>
                  <ul className="flow-col flow-hosts">
                    {model.hosts.map((h) => {
                      const run = model.rs
                        .filter((r) => r.host === h && r.kind === "running")
                        .reduce((a, r) => a + r.count, 0);
                      const wait = model.rs
                        .filter((r) => r.host === h && r.kind === "waiting")
                        .reduce((a, r) => a + r.count, 0);
                      return (
                        <li key={h} style={{ height: PITCH }}>
                          <span className="node">
                            <HostLink name={h} />
                            <span className="muted small">
                              {run} busy{wait ? `, ${wait} waiting` : ""}
                            </span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </section>
            <Section
              title="Jobs"
              id="jobs"
              aside={
                <div className="seg seg-wrap" role="group" aria-label="Filter jobs">
                  {(["all", "running", "waiting", "failed", "done"] as const).map((k) => (
                    <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>
                      {k === "all" ? `All ${jobs.length}` : `${KIND_LABEL[k]} ${count(k)}`}
                    </button>
                  ))}
                </div>
              }
            >
              {shown.length === 0 ? (
                <Empty title="No jobs in this view" />
              ) : (
                <ul className="rows">
                  {shown.map((j) => {
                    const k = jobKind(j.state, j.exitCode);
                    return (
                      <li
                        key={`${j.hostId}:${j.id}`}
                        className="row job-row"
                        {...linked(`${j.hostId}:${j.id}`)}
                        title={[j.project, j.branch, j.phase].filter(Boolean).join(" @ ")}
                      >
                        <span className={`dot dot-${k}`} aria-hidden="true" />
                        <span className="row-main">
                          <strong>{j.title ?? `Job ${j.id}`}</strong>
                          <span className="muted small">
                            <ProjectLink hostId={j.hostId} project={j.project}>
                              {j.kind === "lease" && !j.project ? `${laneLabel(j)} lease` : projectName(j.project)}
                            </ProjectLink>
                            {j.branch ? ` @ ${j.branch}` : ""}
                          </span>
                        </span>
                        <span
                          className="row-state"
                          title={`${stateLabel(j, k)}${j.exitCode ? ` (exit ${j.exitCode})` : ""}`}
                        >
                          {stateLabel(j, k)}
                          {j.exitCode ? ` (exit ${j.exitCode})` : ""}
                        </span>
                        <span className="row-host" title={j.hostName}>
                          <HostLink name={j.hostName} />
                        </span>
                        <span className="row-num mono small">
                          {j.peakMemoryBytes === null ? "" : bytes(j.peakMemoryBytes)}
                        </span>
                        <span className="row-age muted small">
                          {j.startedAt && j.finishedAt ? (
                            duration((Date.parse(j.finishedAt) - Date.parse(j.startedAt)) / 1000)
                          ) : (
                            <Time iso={j.submittedAt} />
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Section>
          </>
        )}
      </Async>
    </>
  );
}
