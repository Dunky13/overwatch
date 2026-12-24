import type { ProjectView } from "@overwatch/protocol";
import { byRepo } from "./pages/Projects.tsx";

const p = (path: string, worktrees: string[] | null, hostId = "h1", mainWorktree?: string): ProjectView => ({
  path,
  name: path.split("/").at(-1) ?? path,
  kind: worktrees ? "git" : "plain",
  markers: [],
  lastModified: "2026-12-14T00:00:00Z",
  hostId,
  hostName: hostId,
  flags: [],
  git: worktrees && {
    branch: "main",
    head: "a",
    lastCommitAt: null,
    lastCommitSubject: null,
    remotes: [],
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: 0,
    modified: 0,
    untracked: 0,
    stashes: 0,
    localBranches: 1,
    unpushedBranches: [],
    worktrees,
    mainWorktree,
    latestTag: null,
  },
});

describe("byRepo", () => {
  it("nests worktrees under their main checkout, per host, and keeps lone projects alone", () => {
    const repos = byRepo([
      p("/t3/wt/app/a-1", ["/code/app", "/t3/wt/app/a-2"]),
      p("/t3/wt/app/a-2", ["/code/app", "/t3/wt/app/a-1"]),
      p("/code/app", ["/t3/wt/app/a-1", "/t3/wt/app/a-2"]),
      p("/code/app", [], "h2"),
      p("/notes", null),
    ]);
    expect(repos.map((r) => [r.key, r.main.path, r.worktrees.map((w) => w.path)])).toEqual([
      ["h1:/code/app", "/code/app", ["/t3/wt/app/a-1", "/t3/wt/app/a-2"]],
      ["h2:/code/app", "/code/app", []],
      ["h1:/notes", "/notes", []],
    ]);
  });

  it("puts folders outside git after the projects", () => {
    expect(byRepo([p("/a-leftover", null), p("/z-project", [])]).map((r) => r.path)).toEqual([
      "/z-project",
      "/a-leftover",
    ]);
  });

  it("groups worktrees whose main checkout was not scanned, by the daemon's main checkout", () => {
    const repos = byRepo([
      p("/t3/wt/x-1", ["/elsewhere/x", "/t3/wt/x-2"], "h1", "/elsewhere/x"),
      p("/t3/wt/x-2", ["/elsewhere/x", "/t3/wt/x-1"], "h1", "/elsewhere/x"),
    ]);
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({ path: "/elsewhere/x", main: { path: "/t3/wt/x-1" } });
  });
});
