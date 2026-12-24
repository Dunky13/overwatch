import { useMemo } from "react";
import { Link } from "react-router";
import { isT3Transcript, jobWaiting, type ProjectView, type ThreadView } from "@overwatch/protocol";
import type { z } from "zod";
import { plural, relTime, usd } from "../format.ts";
import { GoingOnSections } from "../goingOn.tsx";
import { CommitHeatmap, type DayCount } from "../heatmap.tsx";
import { HostName } from "../identity.tsx";
import { useForgesData } from "../integrations.ts";
import {
  useHosts,
  useOverview,
  useProjectActivity,
  useProjects,
  useQueue,
  useThreads,
  useUsage,
  useWhatsGoingOn,
} from "../queries.ts";
import { projectName } from "../threadStats.ts";
import { Async, Empty, ExtLink, Loading, PageHeader, Section, Time } from "../ui.tsx";
import { remoteWebUrl } from "../url.ts";
import { CiRun, RepoRow, SOURCE_LABEL } from "./Dev.tsx";
import { NotChecked } from "./HomelabGuest.tsx";
import { Attention, headline } from "./Overview.tsx";
import { byRepo, RepoRows, type Repo } from "./Projects.tsx";

type Thread = z.infer<typeof ThreadView>;

const checkouts = (r: Repo): ProjectView[] => [r.main, ...r.worktrees];
const hostOf = (r: Repo) => r.main.hostId;
const webOf = (r: Repo): string | null => {
  const remotes = r.main.git?.remotes ?? [];
  const origin = remotes.find((x) => x.name === "origin") ?? remotes[0];
  return origin ? remoteWebUrl(origin.url) : null;
};
const sameUrl = (a: string, b: string) => a.replace(/\/$/, "").toLowerCase() === b.replace(/\/$/, "").toLowerCase();

type Scope = {
  name: string;
  /** The opened repository first, then its clones: same remote, on any machine. */
  repos: Repo[];
  /** Its page on the forge, from the git remote. */
  web: string | null;
  /** Whether a folder, or the bare name an agent job reports, belongs to this project. */
  owns: (hostId: string, project: string | null) => boolean;
  /** A bare name that this project shares with another repository on that machine. */
  shares: (hostId: string, project: string | null) => boolean;
  /** For figures that name a folder but no machine: "shared" when another project uses that folder elsewhere. */
  anywhere: (folder: string) => "mine" | "shared" | null;
};

const and = new Intl.ListFormat("en");

/** Everything that is this project, wherever it is checked out. Null when no machine reports the folder. */
export function scopeOf(all: ProjectView[], host: string | null, path: string): Scope | null {
  const repos = byRepo(all);
  const start = repos.find(
    (r) => (host === null || hostOf(r) === host) && (r.path === path || checkouts(r).some((p) => p.path === path)),
  );
  if (!start) return null;
  const web = webOf(start);
  const mine = repos.filter((r) => {
    const w = webOf(r);
    return r === start || (web !== null && w !== null && sameUrl(w, web));
  });
  const folders = new Map<string, Repo>();
  const names = new Map<string, Set<Repo>>();
  for (const r of repos)
    for (const [folder, name] of [[r.path, projectName(r.path)], ...checkouts(r).map((p) => [p.path, p.name])]) {
      const key = `${hostOf(r)}:${name}`;
      folders.set(`${hostOf(r)}:${folder}`, r);
      names.set(key, (names.get(key) ?? new Set()).add(r));
    }
  // The deepest folder wins, so a repository inside another one keeps its own work.
  const byFolder = (hostId: string, cwd: string): Repo | null => {
    for (let f = cwd; f; f = f.slice(0, f.lastIndexOf("/"))) {
      const repo = folders.get(`${hostId}:${f}`);
      if (repo) return repo;
    }
    return null;
  };
  // Work runs in repositories: a leftover folder outside git does not make a name ambiguous.
  const byName = (hostId: string, name: string): Repo[] => {
    const named = [...(names.get(`${hostId}:${name}`) ?? [])];
    const inGit = named.filter((r) => r.main.git);
    return inGit.length > 0 ? inGit : named;
  };
  const hostIds = [...new Set(repos.map(hostOf))];
  const isMine = (r: Repo) => mine.includes(r);
  return {
    name: projectName(start.path),
    repos: [start, ...mine.filter((r) => r !== start)],
    web,
    owns: (hostId, project) => {
      if (!project) return false;
      if (project.startsWith("/")) {
        const repo = byFolder(hostId, project);
        return repo !== null && isMine(repo);
      }
      const named = byName(hostId, project);
      return named.length > 0 && named.every(isMine);
    },
    shares: (hostId, project) => {
      if (!project || project.startsWith("/")) return false;
      const named = byName(hostId, project);
      return named.some(isMine) && !named.every(isMine);
    },
    anywhere: (folder) => {
      const users = hostIds.flatMap((h) => byFolder(h, folder) ?? []);
      return users.some(isMine) ? (users.every(isMine) ? "mine" : "shared") : null;
    },
  };
}

/** Commits per day. Clones hold the same commits, so a day counts once: the highest of them. */
export function mergeDays(lists: DayCount[][]): DayCount[] {
  const days = new Map<string, number>();
  for (const { date, count } of lists.flat()) days.set(date, Math.max(days.get(date) ?? 0, count));
  return [...days].map(([date, count]) => ({ date, count })).toSorted((a, b) => a.date.localeCompare(b.date));
}

const THREADS_SHOWN = 8;

function EarlierThreads({ threads }: { threads: Thread[] }) {
  const more = threads.length - THREADS_SHOWN;
  return (
    <Section
      title="Earlier agent threads"
      aside={more > 0 ? <span className="muted small">{more} older not shown</span> : null}
    >
      <ul className="rows">
        {threads.slice(0, THREADS_SHOWN).map((t) => (
          <li key={`${t.hostId}:${t.source}:${t.id}`} className="row">
            <span className="row-main">
              <span className="clamp">{t.title ?? "Untitled"}</span>
            </span>
            <span className="row-state">
              <span className="chip">{SOURCE_LABEL[t.source]}</span>
            </span>
            <span className="row-host" title={t.hostName}>
              <HostName name={t.hostName} size={14} />
            </span>
            <span className="row-age muted small">
              <Time iso={t.updatedAt} />
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

type Forge = NonNullable<ReturnType<typeof useForgesData>["data"]>["forges"][number];
type OnForge = { forge: Forge; repo: Forge["repos"][number] };

function CiAndPrs({ found, down }: { found: OnForge[]; down: string[] }) {
  return (
    <Section title="CI and pull requests">
      {found.length === 0 ? (
        <p className="muted">
          {down.length > 0
            ? `Not checked: ${and.format(down)} could not be read.`
            : "Not checked: Overwatch reads only the most recently active repositories of your forges, and this is not among them."}
        </p>
      ) : (
        found.map(({ forge, repo }) => (
          <ul key={forge.name} className="rows" aria-label={`${repo.fullName} on ${forge.name}`}>
            <RepoRow r={repo} />
            {forge.prs
              .filter((p) => p.repo === repo.fullName)
              .map((p) => (
                <li key={`pr${p.number}`} className="row">
                  <span className="row-main">
                    <ExtLink href={p.htmlUrl}>{p.title}</ExtLink>
                    <span className="muted small">
                      Pull request #{p.number} by {p.author}
                    </span>
                  </span>
                  <span className="row-age muted small">
                    <Time iso={p.updatedAt} />
                  </span>
                </li>
              ))}
            {forge.runs
              .filter((r) => r.repo === repo.fullName)
              .slice(0, 5)
              .map((r) => (
                <CiRun key={r.id} r={r} onProject />
              ))}
          </ul>
        ))
      )}
    </Section>
  );
}

function Details({ scope, usage }: { scope: Scope; usage: ReturnType<typeof useUsage>["data"] }) {
  const gits = scope.repos.flatMap((r) => checkouts(r).flatMap((p) => (p.git ? [p.git] : [])));
  const last = gits.toSorted((a, b) => Date.parse(b.lastCommitAt ?? "1970") - Date.parse(a.lastCommitAt ?? "1970"))[0];
  // Worktrees share the stashes of their repository.
  const stashes = scope.repos.reduce((n, r) => n + (r.main.git?.stashes ?? 0), 0);
  const cost = usage?.projects.filter((u) => scope.anywhere(u.key) === "mine");
  const uncounted = and.format(
    [
      "removed folders",
      usage?.unknownModels.length ? "models without a price" : null,
      usage?.projects.some((u) => scope.anywhere(u.key) === "shared")
        ? "folders that are another project on another machine"
        : null,
    ].filter((x) => x !== null),
  );
  const facts: [string, string | null][] = [
    [
      "Last commit",
      last?.lastCommitAt ? `${last.lastCommitSubject ?? "No message"}, ${relTime(last.lastCommitAt)}` : null,
    ],
    ["Latest tag", last?.latestTag ?? gits.find((g) => g.latestTag)?.latestTag ?? null],
    ["Stashes", stashes ? String(stashes) : null],
    ["Made with", [...new Set(scope.repos.flatMap((r) => r.main.markers))].join(", ") || null],
    [
      "AI cost, 30 days",
      cost && cost.length > 0 ? `About ${usd(cost.reduce((n, u) => n + u.value, 0))}, not counting ${uncounted}` : null,
    ],
  ];
  return facts.some(([, v]) => v) ? (
    <Section title="Details">
      <dl className="facts">
        {facts.map(([k, v]) =>
          v ? (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ) : null,
        )}
      </dl>
    </Section>
  ) : null;
}

function Commits({ scope, a }: { scope: Scope; a: ReturnType<typeof useProjectActivity>["data"] }) {
  const keys = new Set(scope.repos.map((r) => r.key));
  const mine = a?.projects.filter((p) => keys.has(`${p.hostId}:${p.path}`)) ?? [];
  return a && mine.length > 0 ? (
    <Section title={`Commits, last ${a.days} days`}>
      <CommitHeatmap data={mergeDays(mine.map((p) => p.byDay))} days={a.days} end={a.to} label={scope.name} />
    </Section>
  ) : null;
}

type Unread = { hostId: string; hostName: string }[];

function ProjectDetail({ scope, unread }: { scope: Scope; unread: Unread }) {
  const overview = useOverview();
  const now = useWhatsGoingOn();
  const threads = useThreads();
  const queue = useQueue();
  const hosts = useHosts();
  const forges = useForgesData();
  const usage = useUsage({ range: "30d", groupBy: "project", metric: "cost" });
  const commits = useProjectActivity(90);
  // Together, so "all good" never stands above something still loading.
  if ([overview, now, threads, queue, hosts].some((q) => q.isPending) || forges.pending)
    return <Loading label="Loading project" />;

  const { web } = scope;
  const found: OnForge[] = (forges.data?.forges ?? []).flatMap((forge) => {
    const repo = web === null ? undefined : forge.repos.find((r) => sameUrl(r.htmlUrl, web));
    return repo ? [{ forge, repo }] : [];
  });
  const hostNames = [...new Set(scope.repos.map((r) => r.main.hostName))];
  const hostIds = new Set(scope.repos.map(hostOf));
  const silent = (hosts.data?.hosts ?? []).filter((h) => !h.online);
  const silentHere = silent.filter((h) => hostIds.has(h.id));
  const gone = silentHere.filter((h) => !h.asleep).map((h) => h.name);
  const off = silentHere.filter((h) => h.asleep).map((h) => h.name);

  const jobs = queue.data?.jobs ?? [];
  const myJobs = jobs.filter((j) => scope.owns(j.hostId, j.project));
  const jobIds = new Set(myJobs.map((j) => `${j.hostId}:${j.id}`));
  const unclear = jobs.filter((j) => j.kind !== "lease" && scope.shares(j.hostId, j.project)).length;

  const attention = overview.data?.attention.filter((it) =>
    it.path !== undefined && it.host
      ? scope.owns(it.host.id, it.path)
      : it.source.type === "job"
        ? jobIds.has(it.source.id)
        : it.source.type === "repo" &&
          found.some((f) => it.source.id === f.repo.fullName && it.id.includes(`:${f.forge.name}:`)),
  );

  // The hub names a thread's folder only by its last part, so look the folder up.
  const threadsOf = new Map<string, boolean>();
  for (const t of threads.data?.threads ?? [])
    threadsOf.set(`thread:${t.hostId}:${t.id}`, scope.owns(t.hostId, t.project));
  for (const h of threads.data?.timelines ?? [])
    for (const t of h.threads) threadsOf.set(`thread:${h.hostId}:${t.id}`, scope.owns(h.hostId, t.project));
  const isMine = (i: NonNullable<typeof now.data>["running"][number]) =>
    i.kind === "thread"
      ? threadsOf.get(i.id) === true
      : i.kind === "job"
        ? jobIds.has(i.id.replace(/^job:/, ""))
        : i.kind === "ci" && found.some((f) => f.forge.name === i.where && f.repo.fullName === i.project);
  // The page already names the project, and a thread's link is this page.
  const own = (list: NonNullable<typeof now.data>["running"]) =>
    list.filter(isMine).map((i) => ({ ...i, project: null, href: i.kind === "thread" ? undefined : i.href }));
  const running = own(now.data?.running ?? []);
  const ended = own(now.data?.ended ?? []);
  const waiting = myJobs.filter((j) => j.kind !== "lease" && jobWaiting(j)).length;

  // Overlap with a T3 Code thread is known for the last week only: before that, its folders list just the threads.
  const t3Folders = new Set(
    (threads.data?.threads ?? []).filter((t) => t.source === "t3code").map((t) => `${t.hostId}:${t.project}`),
  );
  const ofT3 = (t: Thread) => {
    const line = threads.data?.timelines.find((h) => h.hostId === t.hostId);
    return (
      isT3Transcript(t, line?.threads ?? []) ||
      (t.source !== "t3code" &&
        t3Folders.has(`${t.hostId}:${t.project}`) &&
        Date.parse(t.updatedAt) < Date.parse(line?.since ?? t.updatedAt))
    );
  };
  const shown = new Set([...running, ...ended].map((i) => i.id));
  const earlier = (threads.data?.threads ?? [])
    .filter(
      (t) => !t.archived && !ofT3(t) && !shown.has(`thread:${t.hostId}:${t.id}`) && scope.owns(t.hostId, t.project),
    )
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const here = (list: Unread | undefined, what: string) =>
    (list ?? []).filter((h) => hostIds.has(h.hostId)).map((h) => `${what} on ${h.hostName}`);
  const failed = [
    ...unread.map((h) => `projects on ${h.hostName}`),
    overview.isError ? "what needs attention" : null,
    now.isError ? "what is running" : null,
    threads.isError ? "agent threads" : null,
    ...here(threads.data?.unread, "agent threads"),
    ...here(
      threads.data?.timelines.filter((h) => h.error),
      "T3 Code activity",
    ),
    queue.isError ? "the agent queue" : null,
    ...here(queue.data?.unread, "the agent queue"),
    hosts.isError ? "the machines" : null,
    forges.status === null || forges.status.status === "error" ? "CI" : null,
    ...(forges.data?.forges ?? []).map((f) => (f.error ? `CI on ${f.name}` : null)),
    usage.isError ? "AI cost" : null,
    commits.isError ? "commits per day" : null,
  ].filter((x) => x !== null);
  const notes = [
    failed.length > 0 ? `Could not be read: ${and.format(failed)}.` : null,
    gone.length > 0
      ? `${and.format(gone)} ${gone.length === 1 ? "is" : "are"} not responding, so what is here may be old.`
      : null,
    unclear > 0
      ? `Another project has the same name, so ${plural(unclear, "agent job")} could belong to either and ${unclear === 1 ? "is" : "are"} left out.`
      : null,
  ].filter((x) => x !== null);
  const ciUnread =
    web !== null && forges.data !== null && (found.length === 0 || found.some((f) => f.repo.detailsRead === false));
  // "All good" only when everything was looked at.
  const said =
    attention && ((notes.length + off.length === 0 && !ciUnread) || attention.some((i) => i.severity !== "info"))
      ? ` ${headline(attention)}.`
      : "";

  return (
    <>
      <p className="crumbs">
        <Link to="/projects">Projects</Link>
      </p>
      <PageHeader title={scope.name} lede={`On ${and.format(hostNames)}.${said}`}>
        {web ? (
          <a className="btn" href={web} target="_blank" rel="noreferrer noopener">
            Open on {new URL(web).host}
          </a>
        ) : null}
      </PageHeader>
      <NotChecked what={notes} />
      {off.length > 0 ? (
        <p className="muted small">
          {and.format(off)} {off.length === 1 ? "is" : "are"} switched off on purpose. This is what{" "}
          {off.length === 1 ? "it" : "they"} last reported.
        </p>
      ) : null}
      {attention && attention.length > 0 ? (
        <Attention items={attention} onProject silent={new Set(silent.map((h) => h.id))} />
      ) : null}
      {now.data ? <GoingOnSections running={running} waiting={waiting} ended={ended} /> : null}
      {earlier.length > 0 ? <EarlierThreads threads={earlier} /> : null}
      {forges.data && web ? (
        <CiAndPrs found={found} down={forges.data.forges.filter((f) => f.error).map((f) => f.name)} />
      ) : null}
      <Section title="Where it is">
        <ul className="rows">
          {scope.repos.map((r) => (
            <RepoRows key={r.key} r={r} showHost here />
          ))}
        </ul>
      </Section>
      <Details scope={scope} usage={usage.data} />
      <Commits scope={scope} a={commits.data} />
    </>
  );
}

export function ProjectPage({ host, path }: { host: string | null; path: string }) {
  const q = useProjects();
  const scope = useMemo(() => (q.data ? scopeOf(q.data.projects, host, path) : null), [q.data, host, path]);
  return (
    <Async q={q} label="Loading project">
      {({ unread }) => {
        if (scope) return <ProjectDetail key={scope.repos[0]?.key} scope={scope} unread={unread} />;
        const failed = unread.filter((h) => host === null || h.hostId === host);
        return failed.length > 0 ? (
          <Empty title="Project not read">
            {failed.map((h) => `${h.hostName} could not read its projects: ${h.error}`).join(". ")}
          </Empty>
        ) : (
          <Empty title="No such project">
            No machine reports {path} (any more). Back to <Link to="/projects">Projects</Link>.
          </Empty>
        );
      }}
    </Async>
  );
}
