import { describe, expect, it } from "vitest";
import { z } from "zod";
import type {
  DaemonReport,
  HostSummary,
  IntegrationSnapshot,
  IntegrationStatus,
  PiUpdate,
  Project,
} from "@overwatch/protocol";
import { computeAttention, DAY_MS, type AttentionHost, type AttentionInput } from "../src/attention.ts";
import { openDb, migrateDb } from "../src/db/client.ts";
import { queryMetrics, rollupAndPrune, writeSamples, RAW_RETENTION_MS } from "../src/metrics.ts";
import { deriveMetrics } from "../src/integrations/daemons/ingest.ts";
import { migrationsDir } from "./helpers.ts";

const now = new Date("2026-12-13T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

const summary = (o: Partial<HostSummary> = {}): HostSummary => ({
  id: "h1",
  name: "vega",
  asleep: false,
  daemonVersion: "0.1.0",
  latestDaemonVersion: null,
  outdated: false,
  updateRequested: false,
  roles: [],
  executor: false,
  createdAt: ago(DAY_MS),
  lastSeenAt: ago(5000),
  online: true,
  info: null,
  cpuPercent: 1,
  memUsedBytes: 1,
  memTotalBytes: 2,
  diskMaxPercent: 10,
  diskMaxMount: "/",
  gpuPercent: null,
  gpuMemPercent: null,
  peaks: { cpu: null, mem: null, gpu: null },
  piThrottled: null,
  ...o,
});
const emptySections = {
  host: null,
  system: null,
  ignoredDisks: [],
  projects: null,
  agentQueue: null,
  llmThreads: null,
  skills: null,
  agentConfig: null,
  terminals: null,
  tailscale: null,
  containers: null,
  executorCatalog: null,
  guestUpdates: null,
  security: null,
};
const host = (o: Partial<AttentionHost["sections"]> = {}, s: Partial<HostSummary> = {}): AttentionHost => ({
  summary: summary(s),
  sections: { ...emptySections, ...o },
});
const run = (o: Partial<AttentionInput>) =>
  computeAttention({ now, hosts: [], snapshots: [], statuses: [], guestsRunningYesterday: new Set(), ...o });
const kinds = (o: Partial<AttentionInput>) => run(o).map((i) => i.kind);

type Git = NonNullable<z.infer<typeof Project>["git"]>;
const gitBase: Git = {
  branch: "main",
  head: "abc",
  lastCommitAt: ago(DAY_MS),
  lastCommitSubject: "x",
  remotes: [{ name: "origin", url: "u" }],
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  staged: 0,
  modified: 0,
  untracked: 0,
  stashes: 0,
  localBranches: 1,
  unpushedBranches: [],
  worktrees: [],
  latestTag: null,
};
const project = (name: string, git: Partial<Git>, lastModified = ago(DAY_MS)) => ({
  path: `/code/${name}`,
  name,
  kind: "git" as const,
  markers: [],
  lastModified,
  git: { ...gitBase, ...git },
});
const withProjects = (...projects: ReturnType<typeof project>[]) =>
  host({ projects: { ok: true, roots: [], projects } });

const DEVICE = {
  id: "d",
  name: "n",
  hostname: "nas",
  os: "linux",
  addresses: [],
  online: true,
  lastSeen: null,
  authorized: true,
  keyExpiry: new Date(now.getTime() + 5 * DAY_MS).toISOString(),
  keyExpiryDisabled: false,
  updateAvailable: false,
  tags: [],
};

describe("attention rules", () => {
  it("names the machines a Tailscale key or a grouped update row is about, for their own pages", () => {
    const h = host({});
    const device = { ...DEVICE, hostname: `${h.summary.name}.lan` };
    const [key] = run({ hosts: [h], snapshots: [{ id: "tailscale", data: { devices: [device] } }] });
    expect(key).toMatchObject({
      kind: "tailscale-key",
      hosts: [h.summary.id],
      detail: expect.stringMatching(/^Until \d{4}-\d\d-\d\d$/),
    });
    const pi = (hostId: string, security: number): PiUpdate => ({
      hostId,
      name: hostId,
      online: true,
      asleep: false,
      controlPlane: false,
      blocked: null,
      check: { ok: true, checkedAt: ago(0), pending: security, security, removes: [], refreshError: null },
      job: null,
    });
    const [updates] = run({ piUpdates: [pi("a", 2), pi("b", 0), pi("c", 1)] });
    expect(updates).toMatchObject({ kind: "pi-security-updates", hosts: ["a", "c"] });
  });

  it("flags uncommitted changes only when older than 3 days", () => {
    expect(kinds({ hosts: [withProjects(project("fresh", { modified: 1 }, ago(DAY_MS)))] })).not.toContain(
      "uncommitted",
    );
    expect(kinds({ hosts: [withProjects(project("old", { modified: 1 }, ago(4 * DAY_MS)))] })).toContain("uncommitted");
    expect(kinds({ hosts: [withProjects(project("clean", {}, ago(40 * DAY_MS)))] })).not.toContain("uncommitted");
  });

  it("flags unpushed branches and missing remotes", () => {
    const k = kinds({
      hosts: [withProjects(project("a", { unpushedBranches: ["x"] }), project("b", { remotes: [], upstream: null }))],
    });
    expect(k).toContain("unpushed");
    expect(k).toContain("no-remote");
  });

  it("raises repository-wide items once per repository, not per worktree", () => {
    const shared = { unpushedBranches: ["x"], remotes: [], upstream: null, mainWorktree: "/code/app" };
    const main = project("app", { ...shared, worktrees: ["/wt/app-1", "/wt/app-2"] });
    const wt = (n: number) => ({
      ...project(`app-${n}`, { ...shared, worktrees: ["/code/app"] }),
      path: `/wt/app-${n}`,
    });
    const items = run({ hosts: [withProjects(wt(1), wt(2), main)] });
    const repoItems = items.filter((i) => i.kind === "unpushed" || i.kind === "no-remote");
    expect(repoItems.map((i) => [i.kind, i.title])).toEqual(
      expect.arrayContaining([
        ["unpushed", "app: 1 branch(es) never pushed"],
        ["no-remote", "app has no remote"],
      ]),
    );
    expect(repoItems).toHaveLength(2);
  });

  it("names the repository of a copy an agent left with changes", () => {
    const wt = project("x-1f2e", { modified: 1, mainWorktree: "/code/app" }, ago(4 * DAY_MS));
    const titles = run({ hosts: [withProjects(wt)] }).map((i) => i.title);
    expect(titles).toContain("app (copy x-1f2e): uncommitted changes older than 3 days");
  });

  it("names the host of daemon items and the folder of project items", () => {
    const items = run({
      hosts: [withProjects(project("old", { modified: 1, remotes: [], upstream: null }, ago(4 * DAY_MS)))],
      pairings: [{ id: "p1", hostname: "new", code: "123456" }],
    });
    const by = (kind: string) => items.find((i) => i.kind === kind);
    expect(by("uncommitted")).toMatchObject({ host: { id: "h1", name: "vega" }, path: "/code/old" });
    expect(by("no-remote")).toMatchObject({ host: { id: "h1", name: "vega" }, path: "/code/old" });
    expect(by("pairing-pending")?.host).toBeUndefined();
  });

  it("flags disks over 85 percent, critical over 95", () => {
    const sys = (pct: number) =>
      host({
        system: {
          ok: true,
          cpuPercent: 1,
          perCorePercent: [],
          load: [0, 0, 0],
          memUsedBytes: 0,
          swapUsedBytes: 0,
          swapTotalBytes: 0,
          disks: [{ mount: "/", fs: "ext4", totalBytes: 100, usedBytes: pct }],
          net: [],
          temperaturesC: [],
          topProcesses: [],
          piThrottled: null,
        },
      });
    expect(run({ hosts: [sys(80)] })).toHaveLength(0);
    expect(run({ hosts: [sys(90)] })[0]?.severity).toBe("warn");
    expect(run({ hosts: [sys(97)] })[0]?.severity).toBe("critical");
  });

  it("flags Pi throttling and silent hosts", () => {
    const sys = (t: number) =>
      host({
        system: {
          ok: true,
          cpuPercent: 1,
          perCorePercent: [],
          load: [0, 0, 0],
          memUsedBytes: 0,
          swapUsedBytes: 0,
          swapTotalBytes: 0,
          disks: [],
          net: [],
          temperaturesC: [],
          topProcesses: [],
          piThrottled: t,
        },
      });
    expect(kinds({ hosts: [sys(0)] })).toEqual([]);
    expect(kinds({ hosts: [sys(0x5)] })).toContain("pi-throttled");
    expect(kinds({ hosts: [host({}, { online: false, lastSeenAt: ago(DAY_MS) })] })).toContain("host-silent");
  });

  it("flags failed agent jobs from the last 24h only", () => {
    const job = (finishedAt: string) => ({
      id: 1,
      title: "t",
      project: null,
      branch: null,
      state: "failed",
      phase: null,
      lane: null,
      submittedAt: null,
      startedAt: null,
      finishedAt,
      exitCode: 1,
      peakMemoryBytes: null,
      cpuSeconds: null,
    });
    expect(kinds({ hosts: [host({ agentQueue: { ok: true, jobs: [job(ago(3600_000))] } })] })).toContain(
      "agent-job-failed",
    );
    expect(kinds({ hosts: [host({ agentQueue: { ok: true, jobs: [job(ago(2 * DAY_MS))] } })] })).toEqual([]);
    // It opens that job, not a page to look for it on.
    const failed = host({ agentQueue: { ok: true, jobs: [job(ago(3600_000))] } });
    const link = run({ hosts: [failed] }).find((i) => i.kind === "agent-job-failed")?.source.href ?? "";
    expect(new URL(link, "http://x").pathname).toBe("/queue");
    expect(new URL(link, "http://x").searchParams.get("job")).toMatch(new RegExp(`^${failed.summary.id}:\\d+$`));
    // Cancelling a job is a choice, not a failure; agent-heavy reports it as done with exit 130.
    const cancelled = { ...job(ago(3600_000)), state: "done", exitCode: 130 };
    expect(kinds({ hosts: [host({ agentQueue: { ok: true, jobs: [cancelled] } })] })).toEqual([]);
    // Killed from outside, or called failed by the queue itself: still a failure.
    for (const j of [
      { ...cancelled, exitCode: 143 },
      { ...cancelled, state: "failed" },
    ])
      expect(kinds({ hosts: [host({ agentQueue: { ok: true, jobs: [j] } })] })).toEqual(["agent-job-failed"]);
  });

  it("flags stale LLM threads whose project has uncommitted work", () => {
    const thread = {
      source: "claude" as const,
      id: "1",
      title: "t",
      project: "/code/p",
      provider: null,
      createdAt: null,
      updatedAt: ago(3 * DAY_MS),
      archived: false,
    };
    const h = host({
      llmThreads: { ok: true, t3codeRunning: false, recent: [thread], counts: [] },
      projects: { ok: true, roots: [], projects: [project("p", { modified: 2 })] },
    });
    expect(kinds({ hosts: [h] })).toContain("stale-thread");
    expect(run({ hosts: [h] }).find((i) => i.kind === "stale-thread")?.source.href).toBe(
      `/projects?host=${h.summary.id}&path=%2Fcode%2Fp`,
    );
  });

  it("covers Proxmox, OPNsense, Tailscale, forges and k3s snapshots", () => {
    const snapshots: IntegrationSnapshot[] = [
      {
        id: "proxmox",
        data: {
          nodes: [],
          storage: [],
          tasks: [],
          nextId: null,
          guests: [
            {
              vmid: 610,
              type: "lxc",
              name: "grafana",
              node: "pve",
              status: "stopped",
              template: false,
              cpu: 0,
              maxcpu: 1,
              mem: 0,
              maxmem: 1,
              disk: 0,
              maxdisk: 1,
              netin: 0,
              netout: 0,
              uptime: 0,
              tags: [],
            },
          ],
        },
      },
      {
        id: "opnsense",
        data: {
          system: { name: null, version: null },
          firmware: { status: "update", message: "2 updates", updatesAvailable: true, needsReboot: false },
          gateways: [{ name: "WAN_GW", address: null, status: "Offline", delayMs: null, lossPercent: 100 }],
          interfaces: [],
          keaLeases: [],
          keaReservations: [],
          unboundOverrides: [],
          caddy: { domains: [], subdomains: [], handles: [], accessLists: [] },
          services: [],
        },
      },
      {
        id: "tailscale",
        data: {
          devices: [
            {
              id: "d",
              name: "n",
              hostname: "nas",
              os: "linux",
              addresses: [],
              online: true,
              lastSeen: null,
              authorized: true,
              keyExpiry: new Date(now.getTime() + 5 * DAY_MS).toISOString(),
              keyExpiryDisabled: false,
              updateAvailable: false,
              tags: [],
            },
          ],
        },
      },
      {
        id: "forges",
        data: {
          forges: [
            {
              name: "git",
              kind: "forgejo",
              url: "u",
              error: null,
              runs: [],
              prs: [],
              repos: [
                {
                  fullName: "a/b",
                  defaultBranch: "main",
                  openPrs: 2,
                  openIssues: 0,
                  htmlUrl: "u",
                  defaultBranchCi: "failure",
                },
              ],
            },
          ],
        },
      },
      {
        id: "k3s",
        data: {
          metricsServer: false,
          pods: [],
          upgradePlans: null,
          latestK3s: null,
          totalRestarts: 0,
          warningEvents: [],
          nodes: [
            {
              name: "n1",
              ready: false,
              kubeletVersion: "v1",
              cpuAllocatable: 4,
              memAllocatableBytes: 1,
              cpuUsage: null,
              memUsageBytes: null,
              podCount: 0,
              labels: {},
              controlPlane: false,
              cordoned: false,
              osImage: "",
              kernelVersion: "",
            },
          ],
          notReadyPods: [
            {
              namespace: "ns",
              name: "p",
              workload: "api",
              node: null,
              phase: "Pending",
              reason: "ImagePullBackOff",
              restarts: 3,
            },
          ],
        },
      },
    ];
    const items = run({ snapshots, guestsRunningYesterday: new Set([610]) });
    expect(items.find((i) => i.kind === "k3s-pod-not-ready")?.group).toBe("k3s-workload:ns/api");
    expect(items.map((i) => i.kind).toSorted()).toEqual([
      "ci-failing",
      "firmware",
      "gateway-down",
      "guest-stopped",
      "k3s-node-not-ready",
      "k3s-pod-not-ready",
      "prs-waiting",
      "tailscale-key",
    ]);
    expect(run({ snapshots, guestsRunningYesterday: new Set() }).map((i) => i.kind)).not.toContain("guest-stopped");
  });

  it("surfaces failing integrations and ranks critical before warn before info", () => {
    const statuses: IntegrationStatus[] = [
      {
        id: "proxmox",
        name: "Proxmox VE",
        status: "error",
        pollIntervalSec: 60,
        lastPollAt: null,
        lastError: "HTTP 401",
        reason: null,
      },
    ];
    const items = run({
      statuses,
      hosts: [withProjects(project("a", { unpushedBranches: ["x"] }))],
      snapshots: [
        {
          id: "k3s",
          data: {
            metricsServer: false,
            pods: [],
            upgradePlans: null,
            latestK3s: null,
            totalRestarts: 0,
            warningEvents: [],
            notReadyPods: [],
            nodes: [
              {
                name: "n",
                ready: false,
                kubeletVersion: "",
                cpuAllocatable: 0,
                memAllocatableBytes: 0,
                cpuUsage: null,
                memUsageBytes: null,
                podCount: 0,
                labels: {},
                controlPlane: false,
                cordoned: false,
                osImage: "",
                kernelVersion: "",
              },
            ],
          },
        },
      ],
    });
    expect(items.map((i) => i.severity)).toEqual(["critical", "warn", "info"]);
    expect(items.every((i) => i.source.href.startsWith("/"))).toBe(true);
  });
});

describe("metrics", () => {
  it("rolls raw samples into 5-minute buckets and prunes by retention", () => {
    const { db } = openDb(":memory:");
    migrateDb(db, migrationsDir);
    const t = Date.parse("2026-12-13T12:00:00Z");
    const old = t - RAW_RETENTION_MS - 3600_000;
    writeSamples(
      db,
      [
        { series: "host.cpu", scope: "h", ts: t - 3 * 3600_000 + 1000, value: 10 },
        { series: "host.cpu", scope: "h", ts: t - 3 * 3600_000 + 2000, value: 30 },
        { series: "host.cpu", scope: "h", ts: old, value: 99 },
      ],
      t,
    );
    rollupAndPrune(db, t);
    const recent = queryMetrics(db, { series: "host.cpu", scope: "h", from: t - 4 * 3600_000, to: t, now: t });
    expect(recent.resolution).toBe("raw");
    expect(recent.points.map((p) => p.v)).toEqual([10, 30]);
    // raw older than 48h is gone; asking far back falls back to the 5m rollup (none here for `old`)
    const far = queryMetrics(db, { series: "host.cpu", scope: "h", from: old - 1000, to: t, now: t });
    expect(far.points.some((p) => p.v === 99)).toBe(false);
  });

  it("derives host metrics, including network rate from the previous sample", () => {
    const report: DaemonReport = {
      protocol: 1,
      sentAt: ago(0),
      host: {
        hostname: "h",
        os: "linux",
        osVersion: "",
        kernel: "",
        arch: "",
        model: null,
        cpuCount: 1,
        memTotalBytes: 1000,
        bootTime: ago(1000),
        daemonVersion: "",
        roles: [],
      },
      system: {
        ok: true,
        cpuPercent: 50,
        perCorePercent: [],
        load: [1, 1, 1],
        memUsedBytes: 500,
        swapUsedBytes: 0,
        swapTotalBytes: 0,
        disks: [{ mount: "/", fs: "x", totalBytes: 100, usedBytes: 40 }],
        net: [
          { iface: "eth0", rxBytesTotal: 3000, txBytesTotal: 1000 },
          { iface: "lo", rxBytesTotal: 9, txBytesTotal: 9 },
        ],
        temperaturesC: [],
        topProcesses: [],
        piThrottled: null,
      },
    };
    const s = deriveMetrics("h", report, 20_000, { atMs: 10_000, net: { rx: 1000, tx: 500 } });
    const by = Object.fromEntries(s.map((x) => [x.series, x.value]));
    expect(by).toMatchObject({
      "host.cpu": 50,
      "host.mem": 50,
      "host.disk.max": 40,
      "host.net.rx": 200,
      "host.net.tx": 50,
    });
  });

  describe("config drift", () => {
    type Files = [string, string | null, number][]; // path, hash (null: unreadable), age in hours
    const cfg = (files: Files, truncated = false): AttentionHost["sections"]["agentConfig"] => ({
      ok: true,
      truncated,
      files: files.map(([path, h, hours]) => ({
        path,
        sha256: h === null ? null : h.repeat(64).slice(0, 64),
        size: 10,
        modifiedAt: ago(hours * 3_600_000),
      })),
    });
    const skills = (...names: string[]): AttentionHost["sections"]["skills"] => ({
      ok: true,
      skills: names.map((name) => ({
        name,
        description: null,
        path: `/x/${name}`,
        scope: "claude",
        realPath: `/x/${name}`,
      })),
    });
    const peer = (id: string, name: string, files: Files, sk: string[] = [], truncated = false) =>
      host({ agentConfig: cfg(files, truncated), skills: skills(...sk) }, { id, name, roles: ["workstation"] });
    const drift = (hosts: AttentionHost[]) => run({ hosts }).filter((i) => i.kind === "config-drift");

    it("flags nothing when the copies match, or a single host reports", () => {
      const same: Files = [["~/.claude/CLAUDE.md", "a", 5]];
      expect(drift([peer("h1", "vega", same), peer("h2", "mbp", same)])).toEqual([]);
      expect(drift([peer("h1", "vega", same)])).toEqual([]);
    });

    it("flags the older copy and names the host with the newest one", () => {
      const items = drift([
        peer("h1", "vega", [["~/.claude/CLAUDE.md", "a", 1]]),
        peer("h2", "mbp", [["~/.claude/CLAUDE.md", "b", 50]]),
      ]);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        id: "config-drift:h2",
        severity: "info",
        host: { id: "h2", name: "mbp" },
        title: "Agent config on mbp differs from vega: 1 file",
        source: { href: "/hosts/h2" },
      });
      expect(items[0]?.detail).toContain("~/.claude/CLAUDE.md");
    });

    it("flags a host that lacks a file another host has", () => {
      const items = drift([
        peer("h1", "vega", [
          ["~/.claude/a.md", "a", 1],
          ["~/.codex/b.md", "b", 1],
        ]),
        peer("h2", "mbp", [["~/.claude/a.md", "a", 1]]),
      ]);
      expect(items.map((i) => i.id)).toEqual(["config-drift:h2"]);
      expect(items[0]?.detail).toBe("~/.codex/b.md (missing)");
    });

    it("flags a user skill another host has, but not plugin skills", () => {
      const f: Files = [["~/.claude/a.md", "a", 1]];
      const withPlugin = peer("h1", "vega", f, ["review"]);
      if (withPlugin.sections.skills?.ok)
        withPlugin.sections.skills.skills.push({
          name: "p",
          description: null,
          path: "/p",
          scope: "plugin",
          realPath: "/p",
        });
      const items = drift([withPlugin, peer("h2", "mbp", f)]);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        id: "config-drift:h2",
        title: "Agent config on mbp differs from vega: 1 skill",
      });
      expect(items[0]?.detail).toBe("skill review (missing)");
    });

    it("still compares an offline host on its stored section", () => {
      const a = peer("h1", "vega", [["~/.claude/a.md", "a", 1]]);
      const b = host(
        { agentConfig: cfg([["~/.claude/a.md", "b", 90]]), skills: skills() },
        { id: "h2", name: "mbp", online: false, roles: ["workstation"] },
      );
      expect(drift([a, b]).map((i) => i.id)).toEqual(["config-drift:h2"]);
    });

    it("does not judge a truncated host as missing a file", () => {
      const items = drift([
        peer("h1", "vega", [
          ["~/.claude/a.md", "a", 1],
          ["~/.codex/b.md", "b", 1],
        ]),
        peer("h2", "mbp", [["~/.claude/a.md", "a", 1]], [], true),
      ]);
      expect(items).toEqual([]);
    });

    it("leaves servers and Pis out of the comparison", () => {
      const f: Files = [["~/.claude/a.md", "a", 1]];
      const pi = host({ agentConfig: cfg([["~/.claude/a.md", "b", 90]]) }, { id: "h3", name: "pi", roles: ["pi"] });
      expect(drift([peer("h1", "vega", f), peer("h2", "mbp", f), pi])).toEqual([]);
    });

    it("treats an unreadable file as neither different nor missing", () => {
      const items = drift([
        peer("h1", "vega", [["~/.claude/a.md", "a", 1]]),
        peer("h2", "mbp", [["~/.claude/a.md", null, 90]]),
      ]);
      expect(items).toEqual([]);
    });

    it("ignores a stored section of a daemon that no longer runs the collector", () => {
      const f: Files = [["~/.claude/a.md", "a", 1]];
      const stale = peer("h2", "mbp", [["~/.claude/a.md", "b", 90]]);
      stale.sections.host = {
        hostname: "mbp",
        os: "macos",
        osVersion: "15",
        kernel: "25",
        arch: "aarch64",
        model: null,
        cpuCount: 8,
        memTotalBytes: 1,
        bootTime: ago(DAY_MS),
        daemonVersion: "0.1.0",
        roles: ["workstation"],
        collectors: ["system", "skills"],
      };
      expect(drift([peer("h1", "vega", f), stale])).toEqual([]);
    });

    it("lists at most five files and counts the rest", () => {
      const many = (h: string, hours: number): Files =>
        [1, 2, 3, 4, 5, 6, 7].map((n) => [`~/.claude/f${n}.md`, h, hours]);
      const items = drift([peer("h1", "vega", many("a", 1)), peer("h2", "mbp", many("b", 90))]);
      expect(items[0]?.title).toContain("7 files");
      expect(items[0]?.detail).toMatch(/and 2 more$/);
    });
  });
});

describe("CI queue health", () => {
  const MIN = 60_000;
  type R = {
    repo: string;
    id: string;
    status: "queued" | "running" | "success";
    branch: string;
    queuedAt?: string | null;
    startedAt: string | null;
    durationSec: null;
    htmlUrl: null;
  };
  const mkRun = (id: string, status: R["status"], min: number | null, repo = "o/r"): R => ({
    repo,
    id,
    status,
    branch: "main",
    ...(status === "queued" && min !== null ? { queuedAt: ago(min * MIN) } : {}),
    startedAt: status === "running" && min !== null ? ago(min * MIN) : null,
    durationSec: null,
    htmlUrl: null,
  });
  const forgesStatus = (status: IntegrationStatus["status"]): IntegrationStatus => ({
    id: "forges",
    name: "Forges",
    status,
    pollIntervalSec: 120,
    lastPollAt: null,
    lastError: null,
    reason: null,
  });
  const ci = (runs: R[], status: IntegrationStatus["status"] = "ok") =>
    run({
      statuses: [forgesStatus(status)],
      snapshots: [
        {
          id: "forges",
          data: { forges: [{ name: "git", kind: "forgejo", url: "u", error: null, repos: [], prs: [], runs }] },
        },
      ],
    }).filter((i) => i.kind === "ci-queued-long" || i.kind === "ci-running-long");

  it("raises a queued run from 15 minutes (warn) and from 60 minutes (critical)", () => {
    expect(ci([mkRun("1", "queued", 14)])).toEqual([]);
    expect(ci([mkRun("1", "queued", 15)])).toMatchObject([{ kind: "ci-queued-long", severity: "warn" }]);
    expect(ci([mkRun("1", "queued", 59)])[0]?.severity).toBe("warn");
    expect(ci([mkRun("1", "queued", 60)])[0]?.severity).toBe("critical");
  });
  it("raises a running run from 60 minutes", () => {
    expect(ci([mkRun("1", "running", 59)])).toEqual([]);
    expect(ci([mkRun("1", "running", 60)])).toMatchObject([{ kind: "ci-running-long", severity: "warn" }]);
    expect(ci([mkRun("1", "running", 600)])[0]?.severity).toBe("warn");
  });
  it("emits one item per repo naming the oldest run with the +N more count", () => {
    const items = ci([
      mkRun("1", "queued", 20),
      mkRun("2", "queued", 42),
      mkRun("3", "queued", 30),
      mkRun("4", "queued", 5),
      mkRun("5", "queued", 99, "o/other"),
    ]);
    expect(items.map((i) => i.title).toSorted()).toEqual([
      "o/other: CI run queued 99 min",
      "o/r: CI run queued 42 min (+2 more)",
    ]);
    expect(items.find((i) => i.title.startsWith("o/r"))).toMatchObject({
      detail: "git, branch main",
      source: { type: "repo", id: "o/r", href: "/projects?repo=git%3Ao%2Fr" },
    });
  });
  it("ignores completed runs, runs without a queue time and runs not waiting for a runner", () => {
    expect(ci([mkRun("1", "success", 500), { ...mkRun("2", "queued", 500), queuedAt: null }])).toEqual([]);
    // GitHub waiting/pending and Forgejo blocked leave queuedAt unset.
    const { queuedAt: _, ...approval } = mkRun("3", "queued", 500);
    expect(ci([approval])).toEqual([]);
  });
  it("stays quiet while the forges poll is failing: the snapshot is stale", () => {
    expect(ci([mkRun("1", "queued", 90), mkRun("2", "running", 90)], "error")).toEqual([]);
  });
});
