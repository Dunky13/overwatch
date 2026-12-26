import { Fragment, useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { ProjectFlag, ProjectView } from "@overwatch/protocol";
import { repoPath, waitsForRunner } from "@overwatch/protocol";
import { ThingRow } from "../containerRow.tsx";
import { CiRun, PrRow, queuedCi } from "../forgeRows.tsx";
import { plural } from "../format.ts";
import { CommitHeatmap } from "../heatmap.tsx";
import { identity } from "../identity.tsx";
import { HostLink, OnlyHost, projectHref, useLinkedRow } from "../links.tsx";
import { PROJECT_FILTERS } from "../nav.ts";
import { PageFilters } from "../pageFilters.tsx";
import { checkouts, type Forge, needsYou, type Project, type Repo, useProjectList } from "../projects.ts";
import { useProjectActivity } from "../queries.ts";
import { safeHref } from "../url.ts";
import { Async, Badge, Empty, ErrorState, ExtLink, PageHeader, Section, Time, type Tone } from "../ui.tsx";
import { NotChecked } from "./HomelabGuest.tsx";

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
              <HostLink name={lane} />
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
          <Link className="row-open" to={projectHref(p)}>
            <strong>{p.name}</strong>
          </Link>
        )}
        <span className="muted small mono">{p.path.replace(/^\/(Users|home)\/[^/]+/, "~")}</span>
      </span>
      {showHost ? (
        <span className="row-host" title={p.hostName}>
          <HostLink name={p.hostName} />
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

const matches = (p: Project, query: string) => {
  const text = [
    p.name,
    ...(p.scope?.repos.flatMap(checkouts) ?? []).flatMap((c) => [
      c.name,
      c.path,
      c.hostName,
      c.git?.branch ?? "",
      c.git?.lastCommitSubject ?? "",
      ...c.markers,
    ]),
  ]
    .join(" ")
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((w) => text.includes(w));
};

function Row({
  p,
  linked,
  complete,
}: {
  p: Project;
  linked: ReturnType<typeof useLinkedRow>;
  /** Every source was read, so a project may be called good. */
  complete: boolean;
}) {
  const machines = [...new Set(p.scope?.repos.map((r) => r.main.hostName))];
  // Clones can each be on a branch of their own; the project's page says which.
  const branch = p.scope?.repos.length === 1 ? p.scope.repos[0]?.main.git?.branch : null;
  // Home names a repository on its forge.
  const here = p.found.map((f) => linked(`${f.forge.name}:${f.repo.fullName}`)).find((x) => "ref" in x);
  return (
    <ThingRow
      to={p.to}
      name={p.scope || !p.found[0] ? p.name : <ExtLink href={p.found[0].repo.htmlUrl}>{p.name}</ExtLink>}
      tone={p.needs[0]?.tone ?? (p.sure && complete ? "ok" : "muted")}
      lines={p.needs.map((n) => n.text)}
      meta={
        <>
          {branch ? `${branch} on ` : "On "}
          {machines.length === 0 ? p.found[0]?.forge.name : null}
          {machines.map((m, i) => (
            <Fragment key={m}>
              {i > 0 ? " and " : null}
              <HostLink name={m}>{m}</HostLink>
            </Fragment>
          ))}
          {p.facts.map((f) => `, ${f}`)}
        </>
      }
      linked={here}
    >
      {p.open ? (
        <a className="btn" href={safeHref(p.open.href) ?? undefined} target="_blank" rel="noreferrer noopener">
          {p.open.text}
          <span className="sr-only">: {p.name}</span>
        </a>
      ) : p.at ? (
        <span className="muted small">
          <Time iso={p.at} />
        </span>
      ) : null}
    </ThingRow>
  );
}

/** Pull requests and CI runs over all projects, waiting and newest first. A project's own are on its page. */
function OnTheForges({ forges }: { forges: Forge[] }) {
  const prs = forges
    .flatMap((f) => f.prs.map((p) => ({ f, p })))
    .toSorted((a, b) => b.p.updatedAt.localeCompare(a.p.updatedAt));
  const runs = forges
    .flatMap((f) => f.runs.map((r) => ({ f, r })))
    .toSorted(
      (a, b) =>
        // What waits is what the line above names.
        Number(waitsForRunner(b.r)) - Number(waitsForRunner(a.r)) ||
        (b.r.queuedAt ?? b.r.startedAt ?? "").localeCompare(a.r.queuedAt ?? a.r.startedAt ?? ""),
    );
  const queued = queuedCi(runs.map((x) => x.r));
  return (
    <>
      {prs.length > 0 ? (
        <details className="drill">
          <summary>Open pull requests ({prs.length})</summary>
          <ul className="rows">
            {prs.map(({ f, p }) => (
              <PrRow key={`${f.name}:${p.repo}#${p.number}`} p={p} repo={p.repo} />
            ))}
          </ul>
        </details>
      ) : null}
      {runs.length > 0 ? (
        <details className="drill">
          <summary>
            Recent CI runs ({runs.length}){queued ? `, ${queued}` : ""}
          </summary>
          <ul className="rows">
            {runs.slice(0, 20).map(({ f, r }) => (
              <CiRun key={`${f.name}:${r.repo}-${r.id}`} r={r} />
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

type Filter = (typeof PROJECT_FILTERS)[number]["id"];

export function ProjectsPage() {
  const [params] = useSearchParams();
  const filter: Filter = PROJECT_FILTERS.find((f) => f.id === params.get("filter"))?.id ?? "all";
  const host = params.get("host");
  const linked = useLinkedRow("repo");
  const [query, setQuery] = useState("");
  const { q, all, counts, complete, failed, forges, unplaced } = useProjectList();
  const here = all.filter((p) => host === null || p.scope?.repos.some((r) => r.main.hostId === host));
  const shown = here
    .filter((p) => filter === "all" || (filter === "needs" ? needsYou(p) : p.flags.has(filter)))
    .filter((p) => query.trim() === "" || matches(p, query.trim()));
  const inList = (p: Project) => p.needs.length > 0 || filter !== "all" || query.trim() !== "";
  // Folders outside git are mostly leftovers of agent worktrees, and a repository nobody works on here can wait.
  const folder = (p: Project) => !inList(p) && p.flags.has("plain");
  const away = (p: Project) => !inList(p) && p.scope === null;
  const quiet = (p: Project) => p.needs.length === 0 && !folder(p) && !away(p);
  const asked = params.get("repo");
  const lost = unplaced.filter((it) => host === null || it.host?.id === host).length;
  const groups = [
    { title: "Needs you", part: shown.filter(needsYou) },
    { title: "Worth a look", part: shown.filter((p) => p.needs.length > 0 && !needsYou(p)) },
    {
      title: "No loose ends found, but not everything is checked",
      part: shown.filter((p) => quiet(p) && !(p.sure && complete)),
    },
    { title: "No loose ends found", part: shown.filter((p) => quiet(p) && p.sure && complete) },
  ];
  const folds = [
    { title: "Folders that are not in git", part: shown.filter(folder) },
    { title: "Only on a forge", part: shown.filter(away) },
  ];
  const rows = (part: Project[], title: string) => (
    <ul className="rows" aria-label={title}>
      {part.map((p) => (
        <Row key={p.key} p={p} linked={linked} complete={complete} />
      ))}
    </ul>
  );
  return (
    <>
      <PageHeader title="Projects" />
      <PageFilters
        label="Which projects"
        // On one machine it stays with that machine.
        filters={
          host === null
            ? PROJECT_FILTERS
            : PROJECT_FILTERS.map((f) => ({
                ...f,
                to: `/projects?${new URLSearchParams({ ...(f.id === "all" ? {} : { filter: f.id }), host })}`,
              }))
        }
        current={filter}
        counts={counts(here)}
      />
      <OnlyHost id={host} all="/projects" />
      <NotChecked what={failed} />
      <Async q={q} label="Loading projects">
        {() =>
          all.length === 0 ? (
            <Empty title="No projects reported yet">
              Run overwatchd on a machine (<Link to="/settings">Settings</Link>).
            </Empty>
          ) : (
            <>
              <div className="list-tools">
                <input
                  type="search"
                  aria-label="Find a project"
                  placeholder="Find by name, folder, branch or machine"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <span className="muted small" role="status">
                  {plural(shown.length, "project")}
                </span>
              </div>
              {lost > 0 ? (
                <p className="muted small">
                  {plural(lost, "failed agent job")} could not be matched to one project.{" "}
                  <Link to="/queue">See all jobs</Link>
                </p>
              ) : null}
              {shown.length === 0 ? <Empty title={query ? `Nothing matches "${query}"` : "Nothing here"} /> : null}
              {groups.map(({ title, part }) =>
                part.length > 0 ? (
                  <Section key={title} title={title}>
                    {rows(part, title)}
                  </Section>
                ) : null,
              )}
              {folds.map(({ title, part }) =>
                part.length > 0 ? (
                  <details
                    key={title}
                    className="drill"
                    // An alert can point at a repository that is fine again.
                    open={part.some((p) => p.found.some((f) => `${f.forge.name}:${f.repo.fullName}` === asked))}
                  >
                    <summary>
                      {title} ({part.length})
                    </summary>
                    {rows(part, title)}
                  </details>
                ) : null,
              )}
            </>
          )
        }
      </Async>
      {filter === "all" ? (
        <>
          <OnTheForges forges={forges} />
          <div className="project-history">
            {q.data && q.data.projects.length > 0 ? <ActivityStrip projects={q.data.projects} /> : null}
            <ProjectHeatmap projects={q.data?.projects ?? []} />
          </div>
        </>
      ) : null}
    </>
  );
}
