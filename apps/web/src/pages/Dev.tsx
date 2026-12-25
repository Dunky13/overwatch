import { useMemo, useState } from "react";
import { Link } from "react-router";
import { waitsForRunner, type IntegrationStatus } from "@overwatch/protocol";
import { StackedBars } from "../charts.tsx";
import { ForgesGate } from "../gate.tsx";
import { shortPath, duration, minutesShort, plural, relTime } from "../format.ts";
import { HostMark, identity } from "../identity.tsx";
import { useForgesData } from "../integrations.ts";
import { HostLink, ProjectLink, useLinkedRow } from "../links.tsx";
import { RecentWork } from "../recent.tsx";
import { Kpi, KpiRow } from "../kpi.tsx";
import { useQueue, useThreads } from "../queries.ts";
import { safeHref } from "../url.ts";
import { AgentTimeline } from "./AgentTimeline.tsx";
import { THREAD_RANGES, bucketCounts, projectName, triad, type ThreadRange, type TriadRow } from "../threadStats.ts";
import { Async, Badge, ExtLink, Empty, PageHeader, Section, Sparkline, Time, type Tone } from "../ui.tsx";

const CI_TONE: Record<string, Tone> = {
  success: "ok",
  failure: "bad",
  running: "info",
  queued: "info",
  cancelled: "muted",
  unknown: "muted",
};
/** In the words of the rest of the app, not those of the forge. */
const CI_WORD: Record<string, string> = {
  success: "Passed",
  failure: "Failed",
  running: "Running",
  queued: "Queued",
  cancelled: "Cancelled",
  unknown: "No runs",
};
const SOURCES = ["t3code", "claude", "codex"] as const;
export const SOURCE_LABEL = { t3code: "T3 Code", claude: "Claude Code", codex: "Codex" } as const;
// First three palette slots validate for all-pairs distinction.
const SOURCE_COLOR = { t3code: "var(--s1)", claude: "var(--s2)", codex: "var(--s3)" } as const;

type Forge = NonNullable<ReturnType<typeof useForgesData>["data"]>["forges"][number];

type Repo = Forge["repos"][number];
type Linked = ReturnType<typeof useLinkedRow>;

/** The run that made a repository's default branch red: the newest one that failed there. */
const failedRun = (f: Forge, r: Repo) =>
  f.runs
    .filter((x) => x.repo === r.fullName && x.branch === r.defaultBranch && x.status === "failure")
    .toSorted((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))[0];

/** What is broken stands first, with the way to its log. */
export function FailingCi({ forges, linked }: { forges: Forge[]; linked: Linked }) {
  const failing = forges.flatMap((f) =>
    f.repos.filter((r) => r.defaultBranchCi === "failure").map((r) => ({ f, r, run: failedRun(f, r) })),
  );
  return failing.length === 0 ? null : (
    <Section title="Failing CI" id="failing-ci">
      <ul className="rows">
        {failing.map(({ f, r, run }) => (
          <li key={`${f.name}:${r.fullName}`} className="row pair-row" {...linked(`${f.name}:${r.fullName}`)}>
            <span className="row-main">
              <Badge tone="bad">
                {r.fullName}, {r.defaultBranch}
              </Badge>
              <span className="muted small">
                {run ? (
                  <>
                    Failed <Time iso={run.startedAt} /> on {f.name}
                    {run.durationSec === null ? "" : `, after ${duration(run.durationSec)}`}
                  </>
                ) : (
                  `On ${f.name}. The run itself is not among the recent ones.`
                )}
              </span>
            </span>
            <a
              className="btn"
              href={safeHref(run?.htmlUrl ?? r.htmlUrl) ?? undefined}
              target="_blank"
              rel="noreferrer noopener"
            >
              {run ? "Open the run" : "Open the repository"}
            </a>
          </li>
        ))}
      </ul>
    </Section>
  );
}

export function RepoRow({ r, row }: { r: Repo; row?: ReturnType<Linked> }) {
  return (
    <li className="row" {...row}>
      <span className="row-main">
        <ExtLink href={r.htmlUrl}>
          <strong>{r.fullName}</strong>
        </ExtLink>
        <span className="muted small mono">{r.defaultBranch}</span>
      </span>
      {r.detailsRead === false ? (
        <span className="muted small">CI and pull requests not checked</span>
      ) : (
        <>
          <span className="row-state">
            <Badge tone={CI_TONE[r.defaultBranchCi] ?? "muted"}>{CI_WORD[r.defaultBranchCi]}</Badge>
          </span>
          <span className="row-num mono small">{plural(r.openPrs, "PR")}</span>
          <span className="row-num mono small">{plural(r.openIssues, "issue")}</span>
        </>
      )}
    </li>
  );
}

export function PrRow({ p, repo }: { p: Forge["prs"][number]; repo?: string }) {
  return (
    <li className="row">
      <span className="row-main">
        <ExtLink href={p.htmlUrl}>{p.title}</ExtLink>
        <span className="muted small">
          {repo ? `${repo} ` : "Pull request "}#{p.number} by {p.author}
        </span>
      </span>
      <span className="row-age muted small">
        <Time iso={p.updatedAt} />
      </span>
    </li>
  );
}

// On a project's page the branch tells the runs apart, not the repository.
export function CiRun({ r, onProject = false }: { r: Runs[number]; onProject?: boolean }) {
  return (
    <li className="row">
      <span className="row-main">
        <ExtLink href={r.htmlUrl}>
          {onProject ? (
            <>
              CI run{r.branch ? ` of ${r.branch}` : ""}
              <span className="sr-only">, {r.startedAt ? `started ${relTime(r.startedAt)}` : "not started"}</span>
            </>
          ) : (
            r.repo
          )}
        </ExtLink>
        {onProject ? null : <span className="muted small mono">{r.branch ?? ""}</span>}
      </span>
      <span className="row-state">
        <Badge tone={CI_TONE[r.status] ?? "muted"}>{r.status === "unknown" ? "Unknown" : CI_WORD[r.status]}</Badge>
      </span>
      <span className="row-age muted small">
        <Time iso={r.startedAt} />
      </span>
      <span className="row-num mono small">{duration(r.durationSec)}</span>
    </li>
  );
}

function Forges({ linked }: { linked: Linked }) {
  return (
    <ForgesGate>
      {({ forges }) =>
        forges.length === 0 ? (
          <Empty title="No forges configured" />
        ) : (
          <>
            {forges.map((f) => (
              <div key={f.name} className="group">
                <h3 className="group-title">
                  {f.name} <span className="muted small">{f.kind}</span>
                </h3>
                {f.error ? (
                  <p className="banner banner-bad" role="alert">
                    {f.error}
                  </p>
                ) : null}
                <ul className="rows">
                  {f.repos.map((r) => (
                    <RepoRow key={r.fullName} r={r} row={linked(`${f.name}:${r.fullName}`)} />
                  ))}
                </ul>
                {f.prs.length > 0 ? (
                  <details className="drill">
                    <summary>Open pull requests ({f.prs.length})</summary>
                    <ul className="rows">
                      {f.prs.map((p) => (
                        <PrRow key={`${p.repo}#${p.number}`} p={p} repo={p.repo} />
                      ))}
                    </ul>
                  </details>
                ) : null}
                <details className="drill">
                  <summary>Recent CI runs ({f.runs.length})</summary>
                  <ul className="rows">
                    {f.runs.slice(0, 20).map((r) => (
                      <CiRun key={`${r.repo}-${r.id}`} r={r} />
                    ))}
                  </ul>
                </details>
              </div>
            ))}
          </>
        )
      }
    </ForgesGate>
  );
}

function TriadList({ title, rows, color }: { title: string; rows: TriadRow[]; color: (name: string) => string }) {
  return (
    <section className="triad" aria-label={title}>
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <p className="muted small">No activity in this range.</p>
      ) : (
        <ul>
          {rows.map((r) => (
            <li key={r.name}>
              <span className="triad-name" title={r.name}>
                {title === "Machines" ? (
                  <HostMark name={r.name} size={14} />
                ) : (
                  <i className="swatch" style={{ background: color(r.name) }} aria-hidden="true" />
                )}
                {title === "Machines" ? (
                  <HostLink name={r.name}>{r.name}</HostLink>
                ) : title === "Projects" ? (
                  <ProjectLink hostId={null} project={r.name}>
                    {r.name}
                  </ProjectLink>
                ) : (
                  <span>{r.name}</span>
                )}
              </span>
              <Sparkline
                points={r.counts.map((v, i) => ({ t: i, v }))}
                label={`${r.name} threads over time`}
                floor={0}
                color={color(r.name)}
              />
              <b className="mono">{r.total}</b>
              <span className="muted small mono">{Math.round(r.share * 100)}%</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Threads() {
  const q = useThreads();
  const [range, setRange] = useState<ThreadRange>(THREAD_RANGES[1]);
  const [term, setTerm] = useState("");
  const now = Date.now();
  const stats = useMemo(() => {
    const th = (q.data?.threads ?? []).filter((t) => !t.archived);
    const bySource = bucketCounts(th, (t) => t.source, now, range.bucketMs, range.count);
    return {
      total: th.filter((t) => Date.parse(t.updatedAt) > now - range.count * range.bucketMs).length,
      bySource,
      projects: triad(bucketCounts(th, (t) => projectName(t.project), now, range.bucketMs, range.count)),
      hosts: triad(bucketCounts(th, (t) => t.hostName, now, range.bucketMs, range.count)),
      sources: triad(bySource, 3),
    };
    // `now` is intentionally fixed per data change so buckets do not shift on every render
  }, [q.data, range]);
  const groups = Array.from({ length: range.count }, (_, i) => {
    const t = now - (range.count - i) * range.bucketMs;
    return {
      key: String(i),
      label:
        range.bucketMs < 86_400_000
          ? new Date(t).toLocaleTimeString([], { hour: "2-digit" })
          : new Date(t).toLocaleDateString([], { month: "short", day: "numeric" }),
      segs: SOURCES.map((s) => ({ name: SOURCE_LABEL[s], v: stats.bySource.get(s)?.[i] ?? 0, color: SOURCE_COLOR[s] })),
    };
  });
  const rows = (q.data?.threads ?? [])
    .filter(
      (x) =>
        !x.archived &&
        (!term.trim() ||
          [x.title ?? "", x.project ?? "", x.hostName].some((f) =>
            f.toLowerCase().includes(term.trim().toLowerCase()),
          )),
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <Async q={q} label="Loading threads">
      {() => (
        <>
          <section className="hero" id="threads" aria-labelledby="th-t">
            <div className="hero-head">
              <h2 id="th-t">
                <span className="big-num">{stats.total}</span> <span className="muted">threads</span>
              </h2>
              <div className="tabs" role="group" aria-label="Range">
                {THREAD_RANGES.map((r) => (
                  <button key={r.id} type="button" aria-pressed={range.id === r.id} onClick={() => setRange(r)}>
                    {r.label}
                  </button>
                ))}
              </div>
            </div>
            <ul className="legend">
              {SOURCES.map((s) => (
                <li key={s}>
                  <i className="swatch" style={{ background: SOURCE_COLOR[s] }} aria-hidden="true" />
                  {SOURCE_LABEL[s]}
                </li>
              ))}
            </ul>
            {stats.total === 0 ? (
              <Empty title="No threads in this range" />
            ) : (
              <StackedBars groups={groups} label="Threads updated per period, by source" unit="threads" />
            )}
          </section>
          <div className="triads">
            <TriadList title="Projects" rows={stats.projects} color={(n) => identity(n).color} />
            <TriadList title="Machines" rows={stats.hosts} color={(n) => identity(n).color} />
            <TriadList
              title="Sources"
              rows={stats.sources.map((r) => ({
                ...r,
                name: SOURCE_LABEL[SOURCES.find((s) => s === r.name) ?? "claude"],
              }))}
              color={(n) => SOURCE_COLOR[SOURCES.find((s) => SOURCE_LABEL[s] === n) ?? "claude"]}
            />
          </div>
          <details className="drill">
            <summary>All threads ({rows.length})</summary>
            <label className="field">
              <span>Search</span>
              <input
                type="search"
                value={term}
                onChange={(e) => setTerm(e.target.value)}
                placeholder="Title, project, machine"
              />
            </label>
            <ul className="rows">
              {rows.slice(0, 100).map((t) => (
                <li key={`${t.hostId}:${t.source}:${t.id}`} className="row" title={t.project ?? undefined}>
                  <span className="row-main">
                    <span className="clamp">
                      <ProjectLink hostId={t.hostId} project={t.project}>
                        {t.title ?? "Untitled"}
                      </ProjectLink>
                    </span>
                    <span className="muted small mono">{t.project ? shortPath(t.project, 2) : ""}</span>
                  </span>
                  <span className="row-state">
                    <span className="chip">{SOURCE_LABEL[t.source]}</span>
                  </span>
                  <span className="row-host" title={t.hostName}>
                    <HostLink name={t.hostName} />
                  </span>
                  <span className="row-age muted small">
                    <Time iso={t.updatedAt} />
                  </span>
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </Async>
  );
}

type Runs = Forge["runs"];

// `status` is the forges integration state, undefined while loading; a failing poll means the runs are stale.
export function QueueKpi({
  runs,
  status,
  now = Date.now(),
}: {
  runs: Runs | undefined;
  status: IntegrationStatus["status"] | undefined;
  now?: number;
}) {
  const queued = (runs ?? []).filter(waitsForRunner);
  const times = queued.flatMap((r) => {
    const t = Date.parse(r.queuedAt ?? "");
    return Number.isNaN(t) ? [] : [t];
  });
  const shown = status === "ok" && runs !== undefined;
  return (
    <Kpi
      icon="ci"
      label="Queued CI"
      to="#ci"
      value={shown ? queued.length : "—"}
      caption={queueCaption(status, shown, queued.length, times, now)}
    />
  );
}

function queueCaption(
  status: IntegrationStatus["status"] | undefined,
  shown: boolean,
  count: number,
  times: number[],
  now: number,
): string | undefined {
  if (status === "not-configured") return "forges not configured";
  if (status === "error") return "forges not responding";
  if (!shown) return undefined; // still loading
  if (count === 0) return "none queued";
  if (times.length === 0) return "age unknown";
  return `oldest ${minutesShort(now - Math.min(...times))}`;
}

export function DevPage() {
  const linked = useLinkedRow("repo");
  const forges = useForgesData();
  const threads = useThreads();
  const queue = useQueue();
  const repos = forges.data?.forges.flatMap((f) => f.repos) ?? [];
  const failing = repos.filter((r) => r.defaultBranchCi === "failure").length;
  const active24 = threads.data?.counts.reduce((a, c) => a + c.active24h, 0);
  const projects24 = new Set(
    (threads.data?.threads ?? [])
      .filter((t) => Date.parse(t.updatedAt) > Date.now() - 86_400_000)
      .map((t) => projectName(t.project)),
  ).size;
  return (
    <>
      <PageHeader title="Activity" />
      <KpiRow label="Dev summary">
        <Kpi
          icon="thread"
          label="Threads 24 h"
          to={threads.data ? "#threads" : undefined}
          value={active24 ?? "—"}
          caption={threads.data ? `in ${projects24} ${projects24 === 1 ? "project" : "projects"}` : undefined}
        />
        <Kpi
          icon="ci"
          label="Failing CI"
          to={failing ? "#failing-ci" : "#ci"}
          value={forges.data ? failing : "—"}
          caption={forges.data ? "default branches" : "forges not configured"}
          tone={failing ? "bad" : undefined}
        />
        <Kpi
          icon="git"
          label="Open PRs"
          to="#ci"
          value={forges.data ? repos.reduce((a, r) => a + r.openPrs, 0) : "—"}
          caption={forges.data ? `${repos.reduce((a, r) => a + r.openIssues, 0)} issues` : undefined}
        />
        <QueueKpi runs={forges.data?.forges.flatMap((f) => f.runs)} status={forges.status?.status} />
      </KpiRow>
      <FailingCi forges={forges.data?.forges ?? []} linked={linked} />
      <Section title="Recent work">
        <RecentWork limit={24} />
      </Section>
      {threads.data && threads.data.timelines.length > 0 ? <AgentTimeline timelines={threads.data.timelines} /> : null}
      <Threads />
      <Section title="CI, pull requests and issues" id="ci">
        <Forges linked={linked} />
      </Section>
      <p className="muted small">
        {queue.data ? `${queue.data.jobs.length} agent jobs known. ` : ""}
        <Link to="/queue">Open the agent queue</Link>
      </p>
    </>
  );
}
