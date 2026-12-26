import {
  type AttentionItem,
  type ForgesSnapshot,
  ProjectFlag,
  type ProjectView,
  type QueueList,
  repoPath,
} from "@overwatch/protocol";
import type { z } from "zod";
import { plural } from "./format.ts";
import { settled, unreadText, useForgesData } from "./integrations.ts";
import { projectHref, webOf } from "./links.tsx";
import { type Note, RANK, TONE, without } from "./machines.ts";
import { useHosts, useOverview, useProjects, useQueue } from "./queries.ts";
import { projectName } from "./threadStats.ts";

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

export const checkouts = (r: Repo): ProjectView[] => [r.main, ...r.worktrees];
export const hostOf = (r: Repo) => r.main.hostId;
export const sameUrl = (a: string, b: string) =>
  a.replace(/\/$/, "").toLowerCase() === b.replace(/\/$/, "").toLowerCase();

export type Scope = {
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

/** Finds everything that is one project, wherever it is checked out, starting from one of its repositories. */
function scopes(repos: Repo[]): (start: Repo) => Scope {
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
  return (start) => {
    const web = webOf(start.main);
    const mine = repos.filter((r) => {
      const w = webOf(r.main);
      return r === start || (web !== null && w !== null && sameUrl(w, web));
    });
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
  };
}

/** The project a folder belongs to. Null when no machine reports the folder. */
export function scopeOf(all: ProjectView[], host: string | null, path: string): Scope | null {
  const repos = byRepo(all);
  const start = repos.find(
    (r) => (host === null || hostOf(r) === host) && (r.path === path || checkouts(r).some((p) => p.path === path)),
  );
  return start ? scopes(repos)(start) : null;
}

/** Every project once, however many machines have it. */
export function allScopes(all: ProjectView[]): Scope[] {
  const repos = byRepo(all);
  const find = scopes(repos);
  const seen = new Set<Repo>();
  return repos.flatMap((r) => {
    if (seen.has(r)) return [];
    const scope = find(r);
    for (const x of scope.repos) seen.add(x);
    return [scope];
  });
}

export type Forge = z.infer<typeof ForgesSnapshot>["forges"][number];
export type OnForge = { forge: Forge; repo: Forge["repos"][number] };

/** The repository of this web address on the forges that were read. */
export const onForges = (forges: Forge[], web: string | null): OnForge[] =>
  forges.flatMap((forge) => {
    const repo = web === null ? undefined : forge.repos.find((r) => sameUrl(r.htmlUrl, web));
    return repo ? [{ forge, repo }] : [];
  });

/** The run that made a repository's default branch red: the newest one that failed there. */
export const failedRun = ({ forge, repo }: OnForge) =>
  forge.runs
    .filter((x) => x.repo === repo.fullName && x.branch === repo.defaultBranch && x.status === "failure")
    .toSorted((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))[0];

type Job = z.infer<typeof QueueList>["jobs"][number];

const isOn = (it: AttentionItem, { forge, repo }: OnForge) =>
  it.source.type === "repo" && it.source.id === repo.fullName && it.id.includes(`:${forge.name}:`);

/** Everything on Home that is about this project. */
export const aboutProject = (items: AttentionItem[], scope: Scope, found: OnForge[], jobs: Job[]): AttentionItem[] => {
  const mine = new Set(jobs.filter((j) => scope.owns(j.hostId, j.project)).map((j) => `${j.hostId}:${j.id}`));
  return items.filter((it) =>
    it.path !== undefined && it.host
      ? scope.owns(it.host.id, it.path)
      : it.source.type === "job"
        ? mine.has(it.source.id)
        : found.some((f) => isOn(it, f)),
  );
};

export type Project = {
  key: string;
  name: string;
  /** Its page here, or null when no machine has it. */
  to: string | null;
  scope: Scope | null;
  found: OnForge[];
  /** Ids of the items of Home that are about it. */
  about: string[];
  /** Worst first, one per kind. */
  needs: Note[];
  facts: string[];
  /** Everything about it was read, so with nothing open it may be called good. */
  sure: boolean;
  flags: ReadonlySet<ProjectFlag>;
  /** When it was last committed to, or for a folder outside git last changed. */
  at: string | null;
  /** The one thing there is to open about it. */
  open: { text: string; href: string } | null;
};
type Sources = {
  projects: ProjectView[];
  /** Null when none is set up: then there is no CI to check. */
  forges: Forge[] | null | undefined;
  attention: AttentionItem[] | undefined;
  jobs: Job[] | undefined;
};

const CI_FACT = {
  success: "CI passed",
  running: "CI running",
  queued: "CI queued",
  cancelled: "CI cancelled",
  // Also what a forge that did not answer leaves.
  unknown: "no CI result",
} as const;

/** One line for all items of a kind: a project with ten worktrees has one kind of loose end, not ten. */
function said(kind: string, same: AttentionItem[], name: string, scope: Scope | null, found: OnForge[]): string {
  const [first] = same;
  const n = same.length;
  const unpushed = scope?.repos.reduce((a, r) => a + (r.main.git?.unpushedBranches.length ?? 0), 0) ?? n;
  const prs = found.reduce((a, f) => a + f.repo.openPrs, 0);
  switch (kind) {
    case "uncommitted":
      return `Uncommitted work older than 3 days${n > 1 ? ` in ${n} folders` : first?.host ? ` on ${first.host.name}` : ""}`;
    case "unpushed":
      return `${plural(unpushed, "branch", "branches")} never pushed`;
    case "no-remote":
      return "No remote to push to";
    case "stale-thread":
      return `${plural(n, "agent thread")} stopped with uncommitted work`;
    case "prs-waiting":
      return plural(prs, "open pull request");
    case "agent-job-failed":
      if (n > 1) return `${n} agent jobs failed in the last day`;
  }
  return without(name, without(found[0]?.repo.fullName ?? name, first?.title ?? kind));
}

/** `ci`: a forge is set up, so a project with a remote has CI to check. */
function info(name: string, scope: Scope | null, found: OnForge[], about: AttentionItem[], ci: boolean) {
  const failing = found.find((f) => f.repo.defaultBranchCi === "failure");
  // Straight from the forge: Home can still be loading, and a project with failing CI must never look fine.
  const red: Note[] = failing
    ? [{ kind: "ci-failing", tone: "bad", text: `CI fails on ${failing.repo.defaultBranch}` }]
    : [];
  const items = about.filter((it) => it.kind !== "ci-failing");
  const needs = [...Map.groupBy(items, (it) => it.kind)]
    .map(([kind, same]): Note => ({
      kind,
      tone: same.map((it) => TONE[it.severity]).toSorted((a, b) => RANK[a] - RANK[b])[0] ?? "info",
      text: said(kind, same, name, scope, found),
    }))
    .concat(red)
    .toSorted((a, b) => RANK[a.tone] - RANK[b.tone]);
  const facts = found.flatMap(({ repo }) =>
    repo.detailsRead === false
      ? ["CI not checked"]
      : [
          ...(repo.defaultBranchCi === "failure" ? [] : [CI_FACT[repo.defaultBranchCi]]),
          ...(repo.openIssues > 0 ? [plural(repo.openIssues, "open issue")] : []),
        ],
  );
  // A forge lists only what was active lately.
  const unlisted = ci && Boolean(scope?.web) && found.length === 0;
  if (unlisted) facts.push("CI not checked");
  const run = failing && failedRun(failing)?.htmlUrl;
  const prs = found.flatMap(({ forge, repo }) => forge.prs.filter((p) => p.repo === repo.fullName));
  const [pr] = prs;
  const open = failing
    ? run
      ? { text: "Open the run", href: run }
      : { text: "Open the repository", href: failing.repo.htmlUrl }
    : needs.length === 1 && needs[0]?.kind === "prs-waiting" && prs.length === 1 && pr?.htmlUrl
      ? { text: "Open the pull request", href: pr.htmlUrl }
      : null;
  const sure = !unlisted && found.every((f) => f.repo.detailsRead !== false && f.repo.defaultBranchCi !== "unknown");
  return { about: about.map((it) => it.id), needs, facts, open, sure };
}

/** Every project once, with everything open about it. Repositories that only a forge knows come after your own. */
export function projectList({ projects, forges: known, attention, jobs }: Sources): Project[] {
  const read = attention !== undefined && jobs !== undefined && known !== undefined;
  const forges = known ?? [];
  const ci = known !== null;
  const own = allScopes(projects).map((scope): Project => {
    const all = scope.repos.flatMap(checkouts);
    const start = scope.repos[0]?.main;
    const found = onForges(forges, scope.web);
    const { about, needs, facts, open, sure } = info(
      scope.name,
      scope,
      found,
      aboutProject(attention ?? [], scope, found, jobs ?? []),
      ci,
    );
    const flags = new Set(all.flatMap((p) => p.flags));
    const gits = all.flatMap((p) => p.git ?? []);
    // Home waits three days with changes, and does not mention commits that are only ahead of their remote.
    const also = (flag: ProjectFlag, kind: string, text: string) => {
      if (flags.has(flag) && !needs.some((n) => n.kind === kind)) needs.push({ kind, tone: "info", text });
    };
    also("dirty", "uncommitted", "Uncommitted changes");
    also("unpushed", "unpushed", "Commits not pushed");
    if (gits.length > scope.repos.length) facts.push(`${gits.length} checkouts`);
    return {
      key: scope.repos[0]?.key ?? scope.name,
      name: scope.name,
      to: start ? projectHref({ hostId: start.hostId, path: scope.repos[0]?.path ?? start.path }) : null,
      scope,
      found,
      about,
      needs,
      facts,
      sure: sure && read,
      flags,
      at:
        all.map((p) => p.git?.lastCommitAt ?? p.lastModified).toSorted((a, b) => Date.parse(b) - Date.parse(a))[0] ??
        null,
      open,
    };
  });
  const mine = new Set(own.flatMap((p) => p.found.map((f) => f.repo)));
  const remote = forges.flatMap((forge) =>
    forge.repos
      .filter((repo) => !mine.has(repo))
      .map((repo): Project => {
        const found = [{ forge, repo }];
        const about = (attention ?? []).filter((it) => found.some((f) => isOn(it, f)));
        return {
          key: `${forge.name}:${repo.fullName}`,
          name: repo.fullName,
          to: null,
          scope: null,
          found,
          flags: new Set(),
          at: null,
          ...info(repo.fullName, null, found, about, ci),
        };
      }),
  );
  const worst = ({ needs: [first] }: Project) => (first ? RANK[first.tone] : 3);
  const time = (p: Project) => (p.at ? Date.parse(p.at) : 0);
  return [...own, ...remote].toSorted((a, b) => worst(a) - worst(b) || time(b) - time(a));
}

/** Notes, such as a branch that was never pushed, are worth a look but do not ask for you. */
export const needsYou = (p: Project) => p.needs.some((n) => n.tone !== "info");

// The strip and the page show the same list, so it is worked out once per reading.
let last: { sources: Sources; list: Project[] } | null = null;
function listOnce(sources: Sources): Project[] {
  const { projects, forges, attention, jobs } = sources;
  const s = last?.sources;
  if (!last || s?.projects !== projects || s.forges !== forges || s.attention !== attention || s.jobs !== jobs)
    last = { sources, list: projectList(sources) };
  return last.list;
}

const NONE: ProjectView[] = [];

export function useProjectList() {
  const q = useProjects();
  const forges = useForgesData();
  const overview = useOverview();
  const queue = useQueue();
  const hosts = useHosts();
  const none = forges.status?.status === "not-configured" && settled(forges);
  const read = none ? null : forges.data?.forges;
  const projects = q.data?.projects ?? NONE;
  const attention = overview.data?.attention;
  const all = listOnce({ projects, forges: read, attention, jobs: queue.data?.jobs });
  const having = new Set(projects.map((p) => p.hostId));
  const failed = [
    ...(q.data?.unread.map((h) => `Projects on ${h.hostName} could not be read.`) ?? []),
    ...(hosts.data?.hosts ?? []).map((h) =>
      having.has(h.id) && !h.online && !h.asleep ? `${h.name} is not responding, so its projects may be old.` : null,
    ),
    hosts.isError ? "Whether their machines respond could not be loaded." : null,
    overview.isError ? "What Home knows about them could not be loaded." : null,
    queue.isError ? "The agent queue could not be loaded." : null,
    ...(queue.data?.unread ?? []).map((h) => `The agent queue on ${h.hostName} could not be read.`),
    unreadText("CI and pull requests", forges),
    ...(read ?? []).map((f) => (f.error ? `CI on ${f.name} could not be read: ${f.error}` : null)),
  ];
  const known = Boolean(q.data && attention && queue.data) && !forges.pending && !forges.failed;
  const placed = new Set(all.flatMap((p) => p.about));
  return {
    q,
    all,
    forges: read ?? [],
    failed,
    complete: known && Boolean(hosts.data) && settled(forges) && failed.every((x) => x === null),
    /** Failed jobs whose project no machine has, or that could be of two projects. */
    unplaced: known ? (attention?.filter((it) => it.source.type === "job" && !placed.has(it.id)) ?? []) : [],
    /** How many of these each filter shows. Counted from part of the sources, "needs you" would be too low. */
    counts: (list: Project[]) =>
      q.data && {
        all: list.length,
        needs: known ? list.filter(needsYou).length : undefined,
        ...Object.fromEntries(ProjectFlag.options.map((f) => [f, list.filter((p) => p.flags.has(f)).length])),
      },
  };
}
