import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { ProjectView } from "@overwatch/protocol";
import { ProjectFlag, repoPath } from "@overwatch/protocol";
import { useHosts, useProjectActivity, useProjects } from "../queries.ts";
import { HostName, identity } from "../identity.tsx";
import type { IconName } from "../icons.tsx";
import { Kpi, KpiRow } from "../kpi.tsx";
import { CommitHeatmap } from "../heatmap.tsx";
import { Async, Badge, Empty, ErrorState, PageHeader, Time, type Tone } from "../ui.tsx";

const FLAG_LABEL: Record<ProjectFlag, string> = {
  dirty: "Uncommitted",
  unpushed: "Not pushed",
  "no-remote": "No remote",
  stale: "Stale",
  plain: "Not in git",
};
const parentOf = (p: string) => p.split("/").slice(0, -1).join("/") || "/";
type Group = "none" | "host" | "root";

/** One repository on one host: its main checkout (or the first checkout seen) and its other worktrees. */
export type Repo = { key: string; path: string; main: ProjectView; worktrees: ProjectView[] };
export function byRepo(list: ProjectView[]): Repo[] {
  const m = new Map<string, ProjectView[]>();
  for (const p of list) {
    const key = `${p.hostId}:${repoPath(p)}`;
    m.set(key, [...(m.get(key) ?? []), p]);
  }
  return (
    [...m]
      .flatMap(([key, ps]) => {
        const first = ps[0];
        if (!first) return [];
        const path = repoPath(first);
        const main = ps.find((p) => p.path === path) ?? first;
        return [{ key, path, main, worktrees: ps.filter((p) => p !== main) }];
      })
      // Folders that are not in git, mostly leftovers of agent worktrees, come after the real projects.
      .toSorted((a, b) => Number(!a.main.git) - Number(!b.main.git) || a.path.localeCompare(b.path))
  );
}

export const searchProjects = (list: ProjectView[], term: string): ProjectView[] => {
  const t = term.trim().toLowerCase();
  if (!t) return list;
  return list.filter((p) =>
    [p.name, p.path, p.git?.branch ?? "", p.git?.lastCommitSubject ?? "", p.hostName, ...p.markers].some((f) =>
      f.toLowerCase().includes(t),
    ),
  );
};

// Uncommitted and plain are already said by the file counts and the "not git" branch cell.
const ROW_FLAGS: { f: ProjectFlag; text: string; tone: Tone }[] = [
  { f: "unpushed", text: "unpushed", tone: "info" },
  { f: "no-remote", text: "no remote", tone: "muted" },
  { f: "stale", text: "stale", tone: "muted" },
];
const DAY = 86_400_000;
const STRIP_DAYS = 30;

export const daysAgo = (p: ProjectView, now = Date.now()): number => {
  const iso = p.git?.lastCommitAt ?? p.lastModified;
  return Math.max(0, (now - Date.parse(iso)) / DAY);
};

// Dot timeline: one lane per host, x = days since the last commit (or last edit for plain folders).
function ActivityStrip({ projects }: { projects: ProjectView[] }) {
  const lanes = [...new Set(projects.map((p) => p.hostName))].toSorted();
  const now = Date.now();
  return (
    <section className="hero" aria-labelledby="act-t">
      <div className="hero-head">
        <h2 id="act-t">Last activity</h2>
        <span className="muted small">days ago</span>
      </div>
      <div className="strip">
        {lanes.map((lane) => (
          <div key={lane} className="strip-lane">
            <span className="strip-name">
              <HostName name={lane} size={14} />
            </span>
            <span className="strip-track">
              {projects
                .filter((p) => p.hostName === lane)
                .map((p) => {
                  const d = daysAgo(p, now);
                  return (
                    <i
                      key={p.path}
                      className={`strip-dot${p.flags.includes("dirty") ? " is-dirty" : ""}`}
                      style={{
                        left: `${(Math.min(d, STRIP_DAYS) / STRIP_DAYS) * 100}%`,
                        background: identity(lane).color,
                      }}
                      title={`${p.name}: ${d < 1 ? "today" : `${Math.floor(d)} d ago`}${p.flags.includes("dirty") ? ", uncommitted changes" : ""}`}
                    />
                  );
                })}
            </span>
          </div>
        ))}
        <div className="strip-axis mono small" aria-hidden="true">
          <span>today</span>
          <span>7</span>
          <span>14</span>
          <span>30+</span>
        </div>
      </div>
    </section>
  );
}

/** The page of the repository a checkout belongs to. */
export const projectHref = (p: Pick<ProjectView, "hostId" | "path">) =>
  `/projects?${new URLSearchParams({ host: p.hostId, path: p.path })}`;

// `here`: on the project's own page, where its name is no link.
function ProjectRow({ p, showHost, here }: { p: ProjectView; showHost: boolean; here: boolean }) {
  const g = p.git;
  const aheadBehind = [g?.ahead ? `${g.ahead} ahead` : "", g?.behind ? `${g.behind} behind` : ""]
    .filter(Boolean)
    .join(", ");
  return (
    <li className="row project-row" title={p.path}>
      <span className="row-main">
        {here ? (
          <strong>{p.name}</strong>
        ) : (
          <Link to={projectHref(p)}>
            <strong>{p.name}</strong>
          </Link>
        )}
        <span className="muted small mono">{p.path.replace(/^\/(Users|home)\/[^/]+/, "~")}</span>
      </span>
      {showHost ? (
        <span className="row-host" title={p.hostName}>
          <HostName name={p.hostName} size={14} />
        </span>
      ) : null}
      <span className="row-branch mono small">
        {g ? (
          <>
            <span className="branch-name" title={g.branch ?? undefined}>
              {g.branch ?? "detached"}
            </span>
            {g.ahead || g.behind ? (
              <b className="ab" title={aheadBehind}>
                <span aria-hidden="true">
                  {g.ahead ? ` ↑${g.ahead}` : ""}
                  {g.behind ? ` ↓${g.behind}` : ""}
                </span>
                <span className="sr-only">{aheadBehind}</span>
              </b>
            ) : null}
          </>
        ) : (
          <span className="muted">not git</span>
        )}
      </span>
      <span className="row-chips">
        {g && g.modified + g.staged > 0 ? <Badge tone="warn">{g.modified + g.staged} modified</Badge> : null}
        {g && g.untracked > 0 ? <Badge tone="warn">{g.untracked} untracked</Badge> : null}
        {ROW_FLAGS.filter((x) => p.flags.includes(x.f)).map((x) => (
          <Badge key={x.f} tone={x.tone}>
            {x.text}
          </Badge>
        ))}
      </span>
      <span className="row-age muted small">
        {g?.lastCommitAt ? <Time iso={g.lastCommitAt} /> : <Time iso={p.lastModified} />}
      </span>
    </li>
  );
}

export function RepoRows({ r, showHost, here = false }: { r: Repo; showHost: boolean; here?: boolean }) {
  const n = r.worktrees.length;
  const dirty = r.worktrees.filter((p) => p.flags.includes("dirty")).length;
  return (
    <>
      <ProjectRow p={r.main} showHost={showHost} here={here} />
      {n > 0 ? (
        <li className="row-worktrees">
          <details>
            <summary className="small">
              {n} more {n === 1 ? "worktree" : "worktrees"} of {r.main.name}
              {dirty > 0 ? <span className="muted">{` · ${dirty} uncommitted`}</span> : null}
            </summary>
            <ul className="rows">
              {r.worktrees.map((p) => (
                <ProjectRow key={`${p.hostId}:${p.path}`} p={p} showHost={showHost} here={here} />
              ))}
            </ul>
          </details>
        </li>
      ) : null}
    </>
  );
}

// Commits per day over the last 90 days, for all projects or one chosen project.
function ProjectHeatmap({ projects }: { projects: ProjectView[] }) {
  const [scope, setScope] = useState("");
  const q = useProjectActivity(90);
  if (q.isError || !q.data) return q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : null;
  const a = q.data;
  const chosen = scope ? a.projects.find((p) => `${p.hostId}:${p.path}` === scope) : undefined;
  const data = chosen ? chosen.byDay : a.totals;
  // Commit days are stored per repository (main checkout), not per worktree.
  const known = new Set(projects.map((p) => `${p.hostId}:${repoPath(p)}`));
  const options = a.projects
    .filter((p) => p.total > 0 && (known.size === 0 || known.has(`${p.hostId}:${p.path}`)))
    .toSorted((x, y) => y.total - x.total);
  return (
    <section className="hero" aria-labelledby="hm-t">
      <div className="hero-head">
        <h2 id="hm-t">Commits, last {a.days} days</h2>
        <label className="field-inline">
          <span className="sr-only">Project</span>
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="">All projects</option>
            {options.map((p) => (
              <option key={`${p.hostId}:${p.path}`} value={`${p.hostId}:${p.path}`}>
                {p.name} ({p.hostName}, {p.total})
              </option>
            ))}
          </select>
        </label>
      </div>
      <CommitHeatmap data={data} days={a.days} end={a.to} label={chosen ? chosen.name : "All projects"} />
    </section>
  );
}

export function ProjectsPage() {
  const [params, setParams] = useSearchParams();
  const flagParsed = ProjectFlag.safeParse(params.get("filter"));
  const filter = flagParsed.success ? flagParsed.data : undefined;
  const host = params.get("host") ?? undefined;
  const [term, setTerm] = useState("");
  const [group, setGroup] = useState<Group>("host");
  const q = useProjects(undefined, host);
  const hosts = useHosts();
  const set = (k: string, v: string | null) => {
    const n = new URLSearchParams(params);
    if (v) n.set(k, v);
    else n.delete(k);
    setParams(n, { replace: true });
  };
  const all = q.data?.projects ?? [];
  // Per repository, like the Overview: a repository counts when any of its checkouts has the flag.
  const allRepos = useMemo(() => byRepo(all), [all]);
  const count = (f: ProjectFlag) =>
    allRepos.filter((r) => [r.main, ...r.worktrees].some((p) => p.flags.includes(f))).length;
  const shown = useMemo(() => {
    const base = filter ? all.filter((p) => p.flags.includes(filter)) : all;
    return searchProjects(base, term);
  }, [all, term, filter]);
  const repos = useMemo(() => byRepo(shown), [shown]);
  const groups = useMemo(() => {
    const m = new Map<string, Repo[]>();
    for (const r of repos) {
      const h = r.main.hostName;
      const key = group === "host" ? h : group === "root" ? `${h}: ${parentOf(r.path)}` : "";
      m.set(key, [...(m.get(key) ?? []), r]);
    }
    return [...m].toSorted((a, b) => a[0].localeCompare(b[0]));
  }, [repos, group]);
  const KPI: { f: ProjectFlag; icon: IconName }[] = [
    { f: "dirty", icon: "folder" },
    { f: "unpushed", icon: "git" },
    { f: "no-remote", icon: "cloud" },
    { f: "stale", icon: "pulse" },
    { f: "plain", icon: "list" },
  ];
  return (
    <>
      <PageHeader title="Projects" />
      <KpiRow label="Filter projects by state">
        {KPI.map((k) => (
          <Kpi
            key={k.f}
            icon={k.icon}
            label={FLAG_LABEL[k.f]}
            value={count(k.f)}
            pressed={filter === k.f}
            onPress={() => set("filter", filter === k.f ? null : k.f)}
            tone={k.f === "dirty" && count("dirty") ? "warn" : undefined}
          />
        ))}
      </KpiRow>
      <div className="filters" role="search">
        <label className="field">
          <span>Search</span>
          <input
            type="search"
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder="Name, path, branch"
          />
        </label>
        <label className="field">
          <span>Machine</span>
          <select value={host ?? ""} onChange={(e) => set("host", e.target.value || null)}>
            <option value="">All machines</option>
            {hosts.data?.hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Group by</span>
          <select
            value={group}
            onChange={(e) => setGroup(e.target.value === "host" || e.target.value === "root" ? e.target.value : "none")}
          >
            <option value="host">Machine</option>
            <option value="root">Folder</option>
            <option value="none">Nothing</option>
          </select>
        </label>
      </div>
      <Async q={q} label="Loading projects">
        {(d) =>
          shown.length === 0 ? (
            <Empty title={d.total === 0 ? "No projects reported yet" : "No projects match"}>
              {d.total === 0 ? (
                <>
                  Run overwatchd on a host (<Link to="/settings">Settings</Link>).
                </>
              ) : (
                "Try a different filter or search."
              )}
            </Empty>
          ) : (
            <>
              <p className="muted small" aria-live="polite">
                {repos.length} {repos.length === 1 ? "project" : "projects"}, {shown.length}{" "}
                {shown.length === 1 ? "folder" : "folders"}
              </p>
              {groups.map(([name, list]) => (
                <section key={name} aria-label={name || "Projects"} className="group">
                  {name ? (
                    <h2 className="group-title">
                      {name} <span className="muted">({list.length})</span>
                    </h2>
                  ) : null}
                  <ul className="rows">
                    {list.map((r) => (
                      <RepoRows key={r.key} r={r} showHost={group !== "host"} />
                    ))}
                  </ul>
                </section>
              ))}
            </>
          )
        }
      </Async>
      <div className="project-history">
        {all.length > 0 ? <ActivityStrip projects={all} /> : null}
        <ProjectHeatmap projects={all} />
      </div>
    </>
  );
}
