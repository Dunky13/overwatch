import { describe, expect, it } from "vitest";
import { DaemonReport, ExecutorJob, repoPath } from "../src/index.ts";

const valid = {
  protocol: 1,
  sentAt: "2026-12-13T10:00:00Z",
  host: {
    hostname: "vega",
    os: "linux",
    osVersion: "12",
    kernel: "6.6",
    arch: "aarch64",
    model: null,
    cpuCount: 4,
    memTotalBytes: 8_000_000_000,
    bootTime: "2026-12-01T00:00:00Z",
    daemonVersion: "0.1.0",
    roles: ["pi"],
  },
  skills: { ok: false, error: "no skills dir" },
};

describe("DaemonReport", () => {
  it("accepts a valid report with a failed section", () => {
    expect(DaemonReport.safeParse(valid).success).toBe(true);
  });
  it("rejects wrong protocol and bad section shapes", () => {
    expect(DaemonReport.safeParse({ ...valid, protocol: 2 }).success).toBe(false);
    expect(DaemonReport.safeParse({ ...valid, system: { ok: true } }).success).toBe(false);
  });
  it("accepts an agentConfig sample, with an unreadable file, and rejects a bad sha256", () => {
    const file = { path: "~/.claude/CLAUDE.md", sha256: "a".repeat(64), size: 10, modifiedAt: "2026-12-18T10:00:00Z" };
    const withConfig = (files: unknown[]) => ({ ...valid, agentConfig: { ok: true, truncated: false, files } });
    expect(DaemonReport.safeParse(withConfig([file, { ...file, path: "~/x.md", sha256: null }])).success).toBe(true);
    expect(DaemonReport.safeParse(withConfig([{ ...file, sha256: "XYZ" }])).success).toBe(false);
  });
  it("rejects a CTID with a reserved host number or without a VLAN digit in executor jobs", () => {
    const accepts = (ctid: number) =>
      ExecutorJob.safeParse({
        id: "j",
        createdAt: "2026-12-13T10:00:00Z",
        spec: { kind: "community-script.install", app: "x", ctid, hostname: "x", mac: "02:ab:cd:00:06:03" },
      }).success;
    expect([603, 700, 62, 1004].filter(accepts)).toEqual([]);
    expect([604, 699, 704].filter(accepts)).toEqual([604, 699, 704]);
  });
});

describe("repoPath", () => {
  const git = (worktrees: string[], mainWorktree?: string | null) => ({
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
  });
  it("uses the daemon's main checkout, else the shorter of itself and its first sibling", () => {
    expect(repoPath({ path: "/x/wt", git: git(["/far/away/main"], "/far/away/main") })).toBe("/far/away/main");
    expect(repoPath({ path: "/code/a", git: git(["/code/a", "/t3/wt/a-2"], "/code/a") })).toBe("/code/a");
    expect(repoPath({ path: "/t3/wt/a-1", git: git(["/code/a", "/t3/wt/a-2"]) })).toBe("/code/a");
    expect(repoPath({ path: "/code/a", git: git(["/t3/wt/a-1", "/t3/wt/a-2"]) })).toBe("/code/a");
    expect(repoPath({ path: "/code/b", git: git([], null) })).toBe("/code/b");
    expect(repoPath({ path: "/notes", git: null })).toBe("/notes");
  });
});
