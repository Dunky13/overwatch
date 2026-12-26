import { useMemo, useState } from "react";
import { StackedBars } from "../charts.tsx";
import { shortPath } from "../format.ts";
import { HostMark, identity } from "../identity.tsx";
import { HostLink, ProjectLink } from "../links.tsx";
import { AGENT_FILTERS } from "../nav.ts";
import { PageFilters } from "../pageFilters.tsx";
import { RecentWork } from "../recent.tsx";
import { useThreads } from "../queries.ts";
import { AgentTimeline } from "./AgentTimeline.tsx";
import { THREAD_RANGES, bucketCounts, projectName, triad, type ThreadRange, type TriadRow } from "../threadStats.ts";
import { Async, Empty, PageHeader, Section, Sparkline, Time } from "../ui.tsx";

const SOURCES = ["t3code", "claude", "codex"] as const;
export const SOURCE_LABEL = { t3code: "T3 Code", claude: "Claude Code", codex: "Codex" } as const;
// First three palette slots validate for all-pairs distinction.
const SOURCE_COLOR = { t3code: "var(--s1)", claude: "var(--s2)", codex: "var(--s3)" } as const;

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

/** What the agents did: one of the two sides of Agents, next to the jobs they queue. */
export function DevPage() {
  const threads = useThreads();
  return (
    <>
      <PageHeader title="Agents" />
      <PageFilters label="Jobs or threads" filters={AGENT_FILTERS} current="threads" />
      <Section title="Recent work">
        <RecentWork limit={24} />
      </Section>
      {threads.data && threads.data.timelines.length > 0 ? <AgentTimeline timelines={threads.data.timelines} /> : null}
      <Threads />
    </>
  );
}
