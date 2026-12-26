import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AttentionItem, ProjectView } from "@overwatch/protocol";
import { MemoryRouter } from "react-router";
import { App } from "./App.tsx";
import { mergeDays, ProjectPage } from "./pages/Project.tsx";
import { scopeOf } from "./projects.ts";

const p = (hostId: string, path: string, remote: string | null, o: { main?: string; plain?: boolean } = {}) =>
  ({
    path,
    name: path.split("/").at(-1) ?? path,
    kind: o.plain ? "plain" : "git",
    markers: [],
    lastModified: "2026-12-20T00:00:00Z",
    hostId,
    hostName: hostId,
    flags: [],
    git: o.plain
      ? null
      : {
          branch: "main",
          head: "a",
          lastCommitAt: "2026-12-20T00:00:00Z",
          lastCommitSubject: "last thing I did",
          remotes: remote ? [{ name: "origin", url: remote }] : [],
          upstream: null,
          ahead: 0,
          behind: 0,
          staged: 0,
          modified: 0,
          untracked: 0,
          stashes: 0,
          localBranches: 1,
          unpushedBranches: [],
          worktrees: [],
          mainWorktree: o.main ?? null,
          latestTag: null,
        },
  }) satisfies ProjectView;

const all = [
  p("mbp", "/code/app", "ssh://forgejo@git.example.com:2222/O/App.git"),
  p("mbp", "/t3/app/x-1f2e", "ssh://forgejo@git.example.com:2222/O/App.git", { main: "/code/app" }),
  p("mbp", "/code/app/vendor/lib", "https://git.example.com/o/lib.git"),
  p("mbp", "/old/app", null, { plain: true }),
  p("studio", "/src/app-clone", "https://git.example.com/o/app"),
  p("studio", "/src/app", "https://git.example.com/other/app.git"),
  p("mbp", "/code/solo", null),
];

describe("scopeOf", () => {
  const scope = scopeOf(all, "mbp", "/code/app");
  it("covers the worktrees and the clones with the same remote, however it is written", () => {
    expect(scope?.repos.map((r) => r.key)).toEqual(["mbp:/code/app", "studio:/src/app-clone"]);
    expect(scopeOf(all, "mbp", "/t3/app/x-1f2e")?.repos).toEqual(scope?.repos);
    expect(scopeOf(all, "mbp", "/gone")).toBeNull();
  });
  it("never joins projects that have no remote", () => {
    expect(scopeOf(all, "mbp", "/code/solo")?.repos).toHaveLength(1);
  });
  it("gives a folder to the deepest repository around it", () => {
    expect(scope?.owns("mbp", "/code/app/apps/web")).toBe(true);
    expect(scope?.owns("mbp", "/t3/app/x-1f2e")).toBe(true);
    expect(scope?.owns("mbp", "/code/app/vendor/lib/src")).toBe(false);
    expect(scope?.owns("mbp", "/code/app-2")).toBe(false);
    expect(scope?.owns("studio", "/code/app")).toBe(false);
  });
  it("takes a bare name only when it can mean nothing else", () => {
    expect(scope?.owns("mbp", "app")).toBe(true); // /old/app is not in git
    expect(scope?.owns("mbp", null)).toBe(false);
    const clone = p("studio", "/src/two/app", "https://git.example.com/o/app");
    const both = scopeOf([...all, clone], "mbp", "/code/app");
    expect(both?.owns("studio", "app")).toBe(false);
    expect(both?.shares("studio", "app")).toBe(true);
    expect(both?.shares("mbp", "app")).toBe(false);
  });
  it("tells a folder of this project from the same folder on a machine where it is another one", () => {
    expect(scope?.anywhere("/code/app/apps/web")).toBe("mine");
    expect(scope?.anywhere("/code/solo")).toBeNull();
    const other = p("studio", "/code/app", "https://git.example.com/o/else");
    expect(scopeOf([...all, other], "mbp", "/code/app")?.anywhere("/code/app")).toBe("shared");
  });
});

it("counts a commit that is on two machines once", () => {
  expect(
    mergeDays([
      [
        { date: "2026-12-02", count: 3 },
        { date: "2026-12-01", count: 1 },
      ],
      [{ date: "2026-12-02", count: 2 }],
    ]),
  ).toEqual([
    { date: "2026-12-01", count: 1 },
    { date: "2026-12-02", count: 3 },
  ]);
});

describe("the page of a project", () => {
  afterEach(() => vi.unstubAllGlobals());
  const at = new Date(Date.now() - 3600_000).toISOString();
  const attention = (id: string, title: string, path: string): AttentionItem => ({
    id,
    severity: "warn",
    kind: "uncommitted",
    title,
    detail: "7 modified",
    host: { id: "mbp", name: "mbp" },
    path,
    source: { type: "project", id: `mbp:${path}`, href: `/projects?host=mbp&path=${encodeURIComponent(path)}` },
  });
  const thread = (id: string, title: string, project: string) => ({
    source: "claude",
    id,
    title,
    project,
    provider: null,
    createdAt: null,
    updatedAt: at,
    archived: false,
    hostId: "mbp",
    hostName: "mbp",
  });
  // Without a link, as the hub sends it for a thread whose folder no machine reports.
  const going = (id: string, title: string) => ({
    id,
    kind: "thread",
    title,
    project: "app",
    where: "mbp",
    at,
    state: "running",
  });
  const ANSWERS: Record<string, unknown> = {
    "/api/projects": { projects: all, total: all.length },
    "/api/overview": {
      generatedAt: at,
      attention: [
        attention("a", "app: uncommitted changes", "/code/app"),
        attention("b", "solo: uncommitted changes", "/code/solo"),
      ],
      summary: {
        hostsTotal: 2,
        hostsOnline: 2,
        hostsAsleep: 0,
        fullestDisk: null,
        projectsTotal: 1,
        projectsDirty: 1,
        guestsRunning: 0,
        guestsTotal: 0,
        podsNotReady: 0,
        openPrs: 0,
        failingCi: 0,
        queueRunning: 0,
        queueWaiting: 0,
      },
      integrations: [],
      dryRun: false,
    },
    "/api/activity/now": {
      running: [going("thread:mbp:t1", "Build it"), going("thread:mbp:t2", "Not mine")],
      waiting: 9,
      ended: [],
    },
    "/api/threads": {
      threads: [
        thread("t1", "Build it", "/code/app"),
        thread("t3", "The first idea", "/code/app/docs"),
        thread("t2", "Not mine", "/code/solo"),
        thread("t4", "Other work", "/code/solo"),
      ],
      counts: [],
      timelines: [],
    },
    "/api/hosts": { hosts: [] },
  };
  const status = {
    id: "forges",
    name: "Forges",
    status: "ok",
    pollIntervalSec: 120,
    lastPollAt: at,
    lastError: null,
    reason: null,
  };
  const kpi = { value: 0, previous: 0, deltaPct: null };
  // Everything answers, and nothing needs a look.
  const CALM: Record<string, unknown> = {
    "/api/overview": Object.assign({}, ANSWERS["/api/overview"], { attention: [] }),
    "/api/queue": { jobs: [], lanes: [] },
    "/api/integrations/forges": { status: { ...status, status: "not-configured" }, snapshot: null },
    "/api/projects/activity": { days: 90, from: "2026-09-26", to: "2026-12-24", totals: [], projects: [] },
    "/api/usage": {
      range: "30d",
      groupBy: "project",
      metric: "cost",
      from: "2026-11-25",
      to: "2026-12-24",
      previousFrom: "2026-10-26",
      previousTo: "2026-11-24",
      kpis: { tokens: kpi, cost: kpi, sessions: kpi },
      tokenParts: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      groups: [],
      days: [],
      models: [],
      projects: [],
      hosts: [],
      unknownModels: [],
      pricing: { verifiedAt: "2026-12-01" },
    },
  };
  const down = (id: string, asleep: boolean) => ({
    id,
    name: id,
    roles: [],
    executor: false,
    createdAt: at,
    lastSeenAt: at,
    online: false,
    info: null,
    cpuPercent: null,
    memUsedBytes: null,
    memTotalBytes: null,
    diskMaxPercent: null,
    diskMaxMount: null,
    gpuPercent: null,
    gpuMemPercent: null,
    peaks: { cpu: null, mem: null, gpu: null },
    piThrottled: null,
    asleep,
    daemonVersion: null,
    latestDaemonVersion: null,
    outdated: false,
    updateRequested: false,
  });
  const open = (path: string, more: Record<string, unknown> = {}, page = <ProjectPage host="mbp" path={path} />) => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const body = { ...ANSWERS, ...more }[url.split("?")[0] ?? ""];
        return Promise.resolve(
          body
            ? new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
            : new Response(JSON.stringify({ error: "down", message: "down" }), { status: 500 }),
        );
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/projects"]}>{page}</MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it("shows this project's work and nothing of another", async () => {
    open("/code/app");
    expect(await screen.findByRole("heading", { level: 1, name: "app" })).toBeInTheDocument();
    expect(screen.getByText("On mbp and studio. 1 thing to look at, nothing urgent.")).toBeInTheDocument();
    const needs = within(screen.getByRole("region", { name: "Needs attention" }));
    expect(needs.getByText("app: uncommitted changes")).toBeInTheDocument();
    expect(needs.queryByRole("link")).toBeNull(); // it would link to this very page
    // A running thread is not repeated as an earlier one.
    expect(screen.getAllByText("Build it")).toHaveLength(1);
    expect(screen.getByText("The first idea")).toBeInTheDocument();
    expect(screen.getByText(/last thing I did/)).toBeInTheDocument();
    for (const other of [/solo/, "Not mine", "Other work", /9 more waiting/])
      expect(screen.queryByText(other)).toBeNull();
  });

  it("says what could not be read instead of looking complete", async () => {
    open("/code/app");
    expect(await screen.findByText(/the agent queue, CI, AI cost, and commits/)).toBeInTheDocument();
  });

  it("calls it all good only when everything was looked at", async () => {
    open("/code/app", CALM);
    expect(await screen.findByText("On mbp and studio. All good.")).toBeInTheDocument();
    expect(screen.queryByText("Not everything is checked.")).toBeNull();
  });

  it("does not say all good about a repository whose CI was not read", async () => {
    const repo = {
      fullName: "O/App",
      defaultBranch: "main",
      openPrs: 0,
      openIssues: 0,
      htmlUrl: "https://git.example.com/O/App",
      defaultBranchCi: "unknown",
      detailsRead: false,
    };
    const forge = { name: "home", kind: "forgejo", url: "x", error: null, repos: [repo], prs: [], runs: [] };
    open("/code/app", {
      ...CALM,
      "/api/integrations/forges": { status, snapshot: { id: "forges", data: { forges: [forge] } } },
    });
    expect(await screen.findByText("CI and pull requests not checked")).toBeInTheDocument();
    expect(screen.getByText("On mbp and studio.")).toBeInTheDocument();
    expect(screen.queryByText("0 PRs")).toBeNull();
  });

  it("names the machine whose agent queue could not be read, and drops the all good", async () => {
    const unread = [
      { hostId: "studio", hostName: "studio", error: "locked" },
      { hostId: "nas", hostName: "nas", error: "not this project's machine" },
    ];
    open("/code/app", { ...CALM, "/api/queue": { jobs: [], lanes: [], unread } });
    expect(await screen.findByText("Could not be read: the agent queue on studio.")).toBeInTheDocument();
    expect(screen.getByText("On mbp and studio.")).toBeInTheDocument();
  });

  it("tells a silent machine from one that is switched off on purpose", async () => {
    open("/code/app", { ...CALM, "/api/hosts": { hosts: [down("mbp", false), down("studio", true)] } });
    expect(await screen.findByText(/^mbp is not responding/)).toBeInTheDocument();
    expect(screen.getByText(/^studio is switched off on purpose/)).toBeInTheDocument();
  });

  it("does not list the transcript of a T3 Code thread as separate work", async () => {
    const span = { start: at, end: at, turns: 1, status: "completed" };
    const lane = { id: "t9", title: "T3 work", project: "/code/app/docs", provider: null, fork: false, spans: [span] };
    const timeline = { hostId: "mbp", hostName: "mbp", since: at, threads: [lane], error: null };
    const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
    const threads = [
      thread("t3", "The first idea", "/code/app/docs"),
      thread("t5", "By hand", "/code/app"),
      { ...thread("t8", "Old T3 work", "/code/app/docs"), source: "t3code", updatedAt: old },
      { ...thread("t7", "Its old transcript", "/code/app/docs"), updatedAt: old },
    ];
    open("/code/app", { ...CALM, "/api/threads": { threads, counts: [], timelines: [timeline] } });
    expect(await screen.findByText("By hand")).toBeInTheDocument();
    expect(screen.getByText("Old T3 work")).toBeInTheDocument();
    expect(screen.queryByText("The first idea")).toBeNull();
    expect(screen.queryByText("Its old transcript")).toBeNull();
  });

  it("opens from the Projects list on the same address, and moves focus there", async () => {
    vi.stubGlobal(
      "EventSource",
      class {
        addEventListener() {}
        close() {}
      },
    );
    open("", { ...CALM, "/api/me": { email: "", devAuth: true } }, <App />);
    const link = await screen.findByRole("link", { name: "solo" });
    link.focus();
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { level: 1, name: "solo" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement?.id).toBe("main"));
  });

  it("takes CI from the forge of its remote, not from a mirror with the same name", async () => {
    const forge = (name: string, host: string) => ({
      name,
      kind: "forgejo",
      url: `https://${host}`,
      error: null,
      repos: [
        {
          fullName: "O/App",
          defaultBranch: "main",
          openPrs: 1,
          openIssues: 0,
          htmlUrl: `https://${host}/O/App`,
          defaultBranchCi: "failure",
        },
      ],
      prs: [{ repo: "O/App", number: 7, title: `PR on ${name}`, author: "me", updatedAt: at, htmlUrl: null }],
      runs: [],
    });
    const ci = (name: string): AttentionItem => ({
      id: `ci:${name}:O/App`,
      severity: "critical",
      kind: "ci-failing",
      title: `CI failing on ${name}`,
      detail: name,
      source: { type: "repo", id: "O/App", href: "/dev" },
    });
    open("/code/app", {
      "/api/overview": Object.assign({}, ANSWERS["/api/overview"], { attention: [ci("home"), ci("mirror")] }),
      "/api/integrations/forges": {
        status,
        snapshot: {
          id: "forges",
          data: { forges: [forge("home", "git.example.com"), forge("mirror", "mirror.example.com")] },
        },
      },
    });
    expect(await screen.findByText("CI failing on home")).toBeInTheDocument();
    expect(screen.getByText("PR on home")).toBeInTheDocument();
    expect(screen.queryByText(/on mirror/)).toBeNull();
  });

  it("says so when no machine reports the folder", async () => {
    open("/gone");
    expect(await screen.findByText("No such project")).toBeInTheDocument();
  });
});
