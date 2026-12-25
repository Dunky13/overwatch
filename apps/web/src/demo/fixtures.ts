// Fictional fleet for the public demo. Every name, address and URL is invented (example.com / example.net,
// 10.x and RFC 5737 ranges); nothing here describes a real network. Timestamps are relative to page load so the
// demo always looks live.
import type { z } from "zod";
import type {
  AgentConfigView,
  HostDetail,
  HostSummary,
  PairingView,
  ProjectView,
  QueueList,
  SkillList,
  ThreadList,
  UnmonitoredList,
} from "@overwatch/protocol";

export const NOW = Date.now();
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const GIB = 1024 ** 3;
export const ago = (ms: number): string => new Date(NOW - ms).toISOString();
export const ahead = (ms: number): string => new Date(NOW + ms).toISOString();
export const dayAgo = (n: number): string => ago(n * DAY).slice(0, 10);

// Deterministic noise: the demo must look the same on every load, apart from the clock.
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const hash = (s: string): number => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
const hex64 = (seed: string): string => {
  const r = rng(hash(seed));
  return Array.from({ length: 64 }, () => Math.floor(r() * 16).toString(16)).join("");
};

type Role = "workstation" | "server" | "pve" | "pi" | "k3s";
type Spec = {
  id: string;
  os: "macos" | "linux";
  osVersion: string;
  kernel: string;
  arch: string;
  model: string | null;
  cpus: number;
  memGiB: number;
  roles: Role[];
  version: string;
  executor?: boolean;
  online?: boolean;
  cpu: number;
  memPct: number;
  disks: { mount: string; fs: string; totalGiB: number; usedPct: number }[];
  gpu?: { name: string; util: number; memTotalGiB: number; memPct: number; tempC: number };
  throttled?: number;
  temp?: number;
  bootDaysAgo: number;
};

const LATEST = "0.2.0";
const SPECS: Spec[] = [
  {
    id: "atlas",
    os: "macos",
    osVersion: "15.2",
    kernel: "24.2.0",
    arch: "aarch64",
    model: "Mac16,1",
    cpus: 12,
    memGiB: 36,
    roles: ["workstation"],
    version: "0.2.0",
    cpu: 34,
    memPct: 71,
    bootDaysAgo: 9,
    disks: [{ mount: "/", fs: "apfs", totalGiB: 926, usedPct: 63 }],
    temp: 52,
  },
  {
    id: "borealis",
    os: "linux",
    osVersion: "Ubuntu 24.04",
    kernel: "6.8.0-48",
    arch: "x86_64",
    model: null,
    cpus: 16,
    memGiB: 64,
    roles: ["workstation"],
    version: "0.1.9",
    cpu: 58,
    memPct: 44,
    bootDaysAgo: 21,
    disks: [
      { mount: "/", fs: "ext4", totalGiB: 953, usedPct: 41 },
      { mount: "/data", fs: "ext4", totalGiB: 3725, usedPct: 88 },
    ],
    gpu: { name: "Acme RTX Demo 4080", util: 47, memTotalGiB: 16, memPct: 62, tempC: 66 },
    temp: 61,
  },
  {
    id: "cirrus",
    os: "linux",
    osVersion: "Debian 12 (Proxmox VE 8.3)",
    kernel: "6.8.12-4-pve",
    arch: "x86_64",
    model: null,
    cpus: 24,
    memGiB: 128,
    roles: ["server", "pve"],
    version: "0.2.0",
    executor: true,
    cpu: 22,
    memPct: 68,
    disks: [
      { mount: "/", fs: "zfs", totalGiB: 465, usedPct: 18 },
      { mount: "/tank", fs: "zfs", totalGiB: 7450, usedPct: 57 },
    ],
    temp: 49,
    bootDaysAgo: 43,
  },
  {
    id: "dune",
    os: "linux",
    osVersion: "Debian 12",
    kernel: "6.6.62+rpt-rpi-2712",
    arch: "aarch64",
    model: "Raspberry Pi 5 Model B Rev 1.0",
    cpus: 4,
    memGiB: 8,
    roles: ["pi", "k3s"],
    version: "0.2.0",
    cpu: 17,
    memPct: 52,
    disks: [{ mount: "/", fs: "ext4", totalGiB: 235, usedPct: 29 }],
    temp: 54,
    bootDaysAgo: 33,
  },
  {
    id: "ember",
    os: "linux",
    osVersion: "Debian 12",
    kernel: "6.6.62+rpt-rpi-v8",
    arch: "aarch64",
    model: "Raspberry Pi 4 Model B Rev 1.5",
    cpus: 4,
    memGiB: 4,
    roles: ["pi", "k3s"],
    version: "0.2.0",
    cpu: 41,
    memPct: 83,
    disks: [{ mount: "/", fs: "ext4", totalGiB: 117, usedPct: 74 }],
    throttled: 5,
    temp: 71,
    bootDaysAgo: 12,
  },
  {
    id: "fjord",
    os: "linux",
    osVersion: "Debian 12",
    kernel: "6.1.0-27",
    arch: "x86_64",
    model: null,
    cpus: 4,
    memGiB: 16,
    roles: ["server"],
    version: "0.2.0",
    online: false,
    cpu: 0,
    memPct: 0,
    bootDaysAgo: 60,
    disks: [{ mount: "/srv", fs: "btrfs", totalGiB: 14900, usedPct: 76 }],
  },
];

const sampleDisks = (s: Spec) =>
  s.disks.map((d) => ({
    mount: d.mount,
    fs: d.fs,
    totalBytes: Math.round(d.totalGiB * GIB),
    usedBytes: Math.round((d.totalGiB * GIB * d.usedPct) / 100),
  }));

const memUsed = (s: Spec) => Math.round((s.memGiB * GIB * s.memPct) / 100);

const infoOf = (s: Spec) => ({
  hostname: s.id,
  os: s.os,
  osVersion: s.osVersion,
  kernel: s.kernel,
  arch: s.arch,
  model: s.model,
  cpuCount: s.cpus,
  memTotalBytes: s.memGiB * GIB,
  bootTime: ago(s.bootDaysAgo * DAY),
  daemonVersion: s.version,
  roles: s.roles,
  collectors: ["system", "projects", "agentQueue", "llmThreads", "skills", "tailscale"],
  reportIntervalSec: 30,
});

const summaryOf = (s: Spec): z.input<typeof HostSummary> => {
  const online = s.online ?? true;
  const outdated = s.version !== LATEST;
  return {
    id: s.id,
    name: s.id,
    roles: s.roles,
    executor: s.executor ?? false,
    createdAt: ago(120 * DAY),
    lastSeenAt: online ? ago(12_000) : ago(3 * HOUR),
    online,
    info: infoOf(s),
    cpuPercent: online ? s.cpu : null,
    memUsedBytes: online ? memUsed(s) : null,
    memTotalBytes: s.memGiB * GIB,
    diskMaxPercent: Math.max(...s.disks.map((d) => d.usedPct)),
    diskMaxMount: s.disks.toSorted((a, b) => b.usedPct - a.usedPct)[0]?.mount ?? null,
    gpuPercent: online && s.gpu ? s.gpu.util : null,
    gpuMemPercent: online && s.gpu ? s.gpu.memPct : null,
    peaks: online
      ? {
          cpu: Math.min(100, s.cpu + 31),
          mem: Math.min(100, s.memPct + 6),
          gpu: s.gpu ? Math.min(100, s.gpu.util + 40) : null,
        }
      : { cpu: null, mem: null, gpu: null },
    piThrottled: s.throttled ?? (s.roles.includes("pi") ? 0 : null),
    asleep: false,
    daemonVersion: s.version,
    latestDaemonVersion: LATEST,
    outdated,
    updateRequested: false,
  };
};

export const hostSummaries = SPECS.map(summaryOf);
export const hostIds = SPECS.map((s) => s.id);

const systemOf = (s: Spec): z.input<typeof HostDetail>["system"] => {
  const r = rng(hash(s.id));
  return {
    ok: true,
    cpuPercent: s.cpu,
    perCorePercent: Array.from({ length: s.cpus }, () =>
      Math.round(Math.min(100, Math.max(1, s.cpu + (r() - 0.5) * 50))),
    ),
    load: [s.cpu / 25, s.cpu / 28, s.cpu / 32],
    memUsedBytes: memUsed(s),
    swapUsedBytes: Math.round(s.memGiB * GIB * 0.02),
    swapTotalBytes: Math.round(s.memGiB * GIB * 0.1),
    disks: sampleDisks(s),
    net: [{ iface: s.os === "macos" ? "en0" : "eth0", rxBytesTotal: 412 * GIB, txBytesTotal: 96 * GIB }],
    temperaturesC: s.temp ? [{ label: "cpu", celsius: s.temp }] : [],
    topProcesses: [
      { pid: 4121, name: s.os === "macos" ? "Xcode Helper" : "node", cpuPercent: s.cpu * 0.6, memBytes: 2 * GIB },
      { pid: 912, name: s.os === "macos" ? "WindowServer" : "postgres", cpuPercent: s.cpu * 0.2, memBytes: GIB },
      { pid: 233, name: "overwatchd", cpuPercent: 0.4, memBytes: 28 * 1024 ** 2 },
    ],
    piThrottled: s.throttled ?? (s.roles.includes("pi") ? 0 : null),
    ...(s.gpu
      ? {
          gpus: [
            {
              index: 0,
              name: s.gpu.name,
              utilPercent: s.gpu.util,
              memUsedBytes: Math.round((s.gpu.memTotalGiB * GIB * s.gpu.memPct) / 100),
              memTotalBytes: s.gpu.memTotalGiB * GIB,
              tempC: s.gpu.tempC,
            },
          ],
        }
      : {}),
  };
};

// ---------- projects ----------

type Git = NonNullable<ProjectView["git"]>;
function proj(
  hostId: string,
  root: string,
  name: string,
  markers: string[],
  git: Partial<Git> | null,
  lastCommitDaysAgo = 1,
  subject = "Tidy up error handling",
): ProjectView {
  const r = rng(hash(hostId + name));
  const commitsByDay = git
    ? Array.from({ length: 90 }, (_, i) => ({ date: dayAgo(i), count: Math.floor(r() ** 3 * 9) })).filter(
        (d) => d.count > 0,
      )
    : undefined;
  const full: ProjectView["git"] = git && {
    branch: "main",
    head: hex64(name).slice(0, 40),
    lastCommitAt: ago(lastCommitDaysAgo * DAY),
    lastCommitSubject: subject,
    remotes: [{ name: "origin", url: `https://git.example.com/acme/${name}.git` }],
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
    mainWorktree: null,
    latestTag: null,
    ...(commitsByDay ? { commitsByDay } : {}),
    ...git,
  };
  const flags: ProjectView["flags"] = [];
  if (full && full.staged + full.modified + full.untracked > 0) flags.push("dirty");
  if (full && (full.ahead > 0 || full.unpushedBranches.length > 0)) flags.push("unpushed");
  if (full && full.remotes.length === 0) flags.push("no-remote");
  if (full && lastCommitDaysAgo > 60) flags.push("stale");
  if (!full) flags.push("plain");
  return {
    path: `${root}/${name}`,
    name,
    kind: full ? "git" : "plain",
    markers,
    lastModified: ago(lastCommitDaysAgo * DAY),
    git: full,
    hostId,
    hostName: hostId,
    flags,
  };
}

const ATLAS_ROOT = "/Users/demo/code";
const BOREALIS_ROOT = "/home/demo/src";
export const projectAt = (host: "atlas" | "borealis", name: string) =>
  `/projects?${new URLSearchParams({ host, path: `${host === "atlas" ? ATLAS_ROOT : BOREALIS_ROOT}/${name}` })}`;
export const projects: ProjectView[] = [
  proj(
    "atlas",
    ATLAS_ROOT,
    "acme-web",
    ["node", "docker"],
    { modified: 3, untracked: 1, latestTag: "v2.8.0" },
    0,
    "Add invoice export button",
  ),
  proj(
    "atlas",
    ATLAS_ROOT,
    "ledger-api",
    ["go", "docker"],
    {
      ahead: 2,
      branch: "feature/batch-import",
      upstream: "origin/feature/batch-import",
      localBranches: 3,
      unpushedBranches: ["spike/csv"],
    },
    2,
    "Batch import: validate rows",
  ),
  proj("atlas", ATLAS_ROOT, "dotfiles", ["nix"], { remotes: [], upstream: null }, 5, "Update shell prompt"),
  proj("atlas", ATLAS_ROOT, "infra-gitops", ["terraform"], { latestTag: "2025.11" }, 74, "Bump ingress chart"),
  proj("atlas", ATLAS_ROOT, "travel-notes", [], null, 12),
  proj(
    "borealis",
    BOREALIS_ROOT,
    "acme-web",
    ["node", "docker"],
    { stashes: 1, behind: 4, latestTag: "v2.8.0" },
    3,
    "Fix flaky checkout test",
  ),
  proj(
    "borealis",
    BOREALIS_ROOT,
    "render-farm",
    ["rust"],
    { staged: 2, modified: 6, branch: "gpu-batching" },
    0,
    "Batch frames per GPU",
  ),
  proj(
    "borealis",
    BOREALIS_ROOT,
    "ml-notebooks",
    ["python"],
    { remotes: [], upstream: null, untracked: 4 },
    96,
    "Add embedding experiments",
  ),
  proj("borealis", BOREALIS_ROOT, "ledger-api", ["go"], {}, 8, "Pin Go toolchain"),
];

// ---------- agent queue, threads, skills ----------

type Job = Omit<z.input<typeof QueueList>["jobs"][number], "hostId" | "hostName">;
const job = (id: number, over: Partial<Job>): Job => ({
  id,
  title: null,
  project: null,
  branch: null,
  state: "done",
  phase: null,
  lane: "default",
  submittedAt: ago(30 * MIN),
  startedAt: ago(29 * MIN),
  finishedAt: ago(25 * MIN),
  exitCode: 0,
  peakMemoryBytes: Math.round(1.4 * GIB),
  cpuSeconds: 210,
  kind: "command",
  canReorder: false,
  ...over,
});

const jobsOf = (hostId: string): Job[] =>
  hostId === "atlas"
    ? [
        job(212, {
          title: "pnpm test --filter web",
          project: `${ATLAS_ROOT}/acme-web`,
          branch: "main",
          state: "running",
          phase: "tests",
          submittedAt: ago(6 * MIN),
          startedAt: ago(5 * MIN),
          finishedAt: null,
          exitCode: null,
          cpuSeconds: 74,
        }),
        job(213, {
          title: "go test ./...",
          project: `${ATLAS_ROOT}/ledger-api`,
          branch: "feature/batch-import",
          state: "queued",
          submittedAt: ago(4 * MIN),
          startedAt: null,
          finishedAt: null,
          exitCode: null,
          peakMemoryBytes: null,
          cpuSeconds: null,
          canReorder: true,
          queuePosition: 1,
          priority: 0,
        }),
        job(214, {
          title: "pnpm build",
          project: `${ATLAS_ROOT}/acme-web`,
          branch: "main",
          state: "queued",
          lane: "qa",
          submittedAt: ago(2 * MIN),
          startedAt: null,
          finishedAt: null,
          exitCode: null,
          peakMemoryBytes: null,
          cpuSeconds: null,
          canReorder: true,
          queuePosition: 2,
          priority: 0,
        }),
        job(211, {
          title: "terraform plan",
          project: `${ATLAS_ROOT}/infra-gitops`,
          exitCode: 1,
          peakMemoryBytes: Math.round(0.6 * GIB),
          cpuSeconds: 18,
        }),
        job(210, {
          title: "go build ./cmd/ledger",
          project: `${ATLAS_ROOT}/ledger-api`,
          submittedAt: ago(2 * HOUR),
          startedAt: ago(2 * HOUR),
          finishedAt: ago(HOUR + 55 * MIN),
        }),
      ]
    : [
        job(88, {
          title: "cargo test --workspace",
          project: `${BOREALIS_ROOT}/render-farm`,
          branch: "gpu-batching",
          state: "running",
          phase: "compile",
          submittedAt: ago(12 * MIN),
          startedAt: ago(11 * MIN),
          finishedAt: null,
          exitCode: null,
          peakMemoryBytes: Math.round(6.2 * GIB),
          cpuSeconds: 640,
        }),
        job(87, {
          title: "pnpm lint",
          project: `${BOREALIS_ROOT}/acme-web`,
          submittedAt: ago(3 * HOUR),
          startedAt: ago(3 * HOUR),
          finishedAt: ago(3 * HOUR - 4 * MIN),
        }),
      ];

type Lane = Omit<z.input<typeof QueueList>["lanes"][number], "hostId" | "hostName" | "canMove">;
const lanesOf = (hostId: string): Lane[] =>
  hostId === "atlas"
    ? [
        { name: "default", label: "Default", concurrency: 2, running: 1, held: 0, waiting: 1 },
        { name: "qa", label: "QA", concurrency: 1, running: 0, held: 0, waiting: 1 },
      ]
    : [{ name: "default", label: "Default", concurrency: 2, running: 1, held: 0, waiting: 0 }];

const threadsOf = (hostId: string) => {
  const t = (
    id: string,
    title: string,
    project: string,
    source: "t3code" | "claude" | "codex",
    mins: number,
    provider: string,
  ) => ({
    source,
    id: `${hostId}-${id}`,
    title,
    project: `${hostId === "atlas" ? ATLAS_ROOT : BOREALIS_ROOT}/${project}`,
    provider,
    createdAt: ago(mins * MIN + 3 * HOUR),
    updatedAt: ago(mins * MIN),
    archived: false,
  });
  return hostId === "atlas"
    ? [
        t("1", "Add CSV batch import", "ledger-api", "t3code", 8, "claudeAgent"),
        t("2", "Invoice export button", "acme-web", "claude", 95, "anthropic"),
        t("3", "Plan terraform ingress bump", "infra-gitops", "codex", 380, "openai"),
        t("4", "Flaky checkout test", "acme-web", "claude", 1500, "anthropic"),
      ]
    : [
        t("1", "Batch frames per GPU", "render-farm", "claude", 22, "anthropic"),
        t("2", "Embedding experiments", "ml-notebooks", "codex", 2900, "openai"),
      ];
};

const timelineOf = (hostId: string) => {
  const span = (
    startH: number,
    lenMin: number,
    status: "completed" | "running" | "stopped" | "failed" = "completed",
  ) => ({
    start: ago(startH * HOUR),
    end: ago(startH * HOUR - lenMin * MIN),
    turns: Math.max(1, Math.round(lenMin / 6)),
    status,
  });
  return {
    since: ago(7 * DAY),
    threads: [
      {
        id: `${hostId}-1`,
        title: "Add CSV batch import",
        project: "ledger-api",
        provider: "claudeAgent",
        fork: false,
        spans: [span(70, 50), span(30, 90), span(2, 60, "running")],
        subagents: { count: 2, spans: [span(29, 25), span(2, 20)] },
      },
      {
        id: `${hostId}-5`,
        title: "Retire legacy auth middleware",
        project: "acme-web",
        provider: "claudeAgent",
        fork: true,
        spans: [span(120, 40), span(46, 35, "failed")],
      },
      {
        id: `${hostId}-6`,
        title: "Refactor billing tables",
        project: "ledger-api",
        provider: "claudeAgent",
        fork: false,
        spans: [span(150, 70), span(100, 20, "stopped")],
      },
    ],
  };
};

const skill = (
  name: string,
  description: string,
  scope: "claude" | "agents" | "plugin" | "project",
  root: string,
  over: object = {},
) => ({
  name,
  description,
  path: `${root}/${name}`,
  scope,
  realPath: `${root}/${name}`,
  ...over,
});
const skillsOf = (hostId: string) => {
  const home = hostId === "atlas" ? "/Users/demo" : "/home/demo";
  return [
    skill("code-review", "Review a change for standards and spec conformance.", "claude", `${home}/.claude/skills`, {
      state: "on",
    }),
    skill("pr", "Write a pull request description from the diff.", "claude", `${home}/.claude/skills`, { state: "on" }),
    skill("api-design", "Design a small, consistent HTTP API.", "claude", `${home}/.claude/skills`, {
      state: "name-only",
    }),
    skill("release-notes", "Draft release notes from merged pull requests.", "agents", `${home}/.agents/skills`),
    ...(hostId === "atlas"
      ? [
          skill("summarize-diff", "Summarize a diff in plain language.", "claude", `${home}/.claude/skills`, {
            state: "on",
          }),
          skill("api-design", "Design a small, consistent HTTP API.", "agents", `${home}/.agents/skills`),
          skill("feature-dev", "Guided feature development.", "plugin", `${home}/.claude/plugins/feature-dev`, {
            plugin: "feature-dev@acme-plugins",
            pluginEnabled: true,
          }),
          skill("experimental-lint", "Try the new lint rules.", "plugin", `${home}/.claude/plugins/lab`, {
            plugin: "lab@acme-plugins",
            pluginEnabled: false,
          }),
        ]
      : []),
  ];
};

const allSkills = hostIds
  .filter((h) => h === "atlas" || h === "borealis")
  .flatMap((h) => skillsOf(h).map((s) => ({ ...s, hostId: h, hostName: h })));

export const skillList: z.input<typeof SkillList> = {
  skills: allSkills,
  duplicates: [
    { name: "api-design", paths: ["/Users/demo/.claude/skills/api-design", "/Users/demo/.agents/skills/api-design"] },
  ],
  usage: [
    { hostId: "atlas", skill: "pr", last30d: 41, lastUsed: dayAgo(0) },
    { hostId: "atlas", skill: "code-review", last30d: 23, lastUsed: dayAgo(1) },
    { hostId: "atlas", skill: "feature-dev:feature-dev", last30d: 9, lastUsed: dayAgo(4) },
    { hostId: "borealis", skill: "pr", last30d: 12, lastUsed: dayAgo(2) },
    { hostId: "borealis", skill: "release-notes", last30d: 2, lastUsed: dayAgo(19) },
  ],
};

// ---------- agent config drift ----------

const cfg = (path: string, seed: string, size: number, ageH: number) => ({
  path,
  sha256: hex64(seed),
  size,
  modifiedAt: ago(ageH * HOUR),
});
const configFilesOf = (hostId: string) =>
  hostId === "atlas"
    ? [
        cfg("~/.claude/CLAUDE.md", "claude-md-new", 4210, 5),
        cfg("~/.claude/settings.json", "settings", 1180, 200),
        cfg("~/.codex/AGENTS.md", "agents-md", 2650, 48),
      ]
    : [cfg("~/.claude/CLAUDE.md", "claude-md-old", 3890, 310), cfg("~/.claude/settings.json", "settings", 1180, 200)];

const configViewOf = (hostId: string): AgentConfigView =>
  hostId === "atlas"
    ? {
        truncated: false,
        rows: configFilesOf("atlas").map((f) => ({ ...f, status: "same" as const })),
        missingSkills: [],
      }
    : {
        truncated: false,
        rows: [
          {
            ...cfg("~/.claude/CLAUDE.md", "claude-md-old", 3890, 310),
            status: "differs",
            newestHost: "atlas",
            newestModifiedAt: ago(5 * HOUR),
          },
          { ...cfg("~/.claude/settings.json", "settings", 1180, 200), status: "same" },
          {
            path: "~/.codex/AGENTS.md",
            sha256: null,
            size: null,
            modifiedAt: null,
            status: "missing",
            newestHost: "atlas",
            newestModifiedAt: ago(48 * HOUR),
          },
        ],
        missingSkills: [{ name: "summarize-diff", host: "atlas" }],
      };

// ---------- host details ----------

const peers = [
  { hostname: "atlas", ips: ["100.64.0.11"], os: "macOS", online: true, lastSeen: null, exitNode: false },
  { hostname: "borealis", ips: ["100.64.0.12"], os: "linux", online: true, lastSeen: null, exitNode: false },
  { hostname: "cirrus", ips: ["100.64.0.13"], os: "linux", online: true, lastSeen: null, exitNode: true },
  { hostname: "fjord", ips: ["100.64.0.16"], os: "linux", online: false, lastSeen: ago(3 * HOUR), exitNode: false },
];

export const hostDetails: Record<string, z.input<typeof HostDetail>> = Object.fromEntries(
  SPECS.map((s) => {
    const workstation = s.roles.includes("workstation");
    const queued = workstation ? jobsOf(s.id) : [];
    const detail: z.input<typeof HostDetail> = {
      host: summaryOf(s),
      genericSections:
        s.id === "cirrus"
          ? [
              {
                name: "zfs",
                reportedAt: ago(40_000),
                data: { pools: [{ name: "tank", health: "ONLINE", scrubAgeDays: 9, capacityPct: 57 }] },
              },
            ]
          : [],
      executorCatalog: s.executor
        ? {
            ok: true,
            scriptsDir: "/opt/community-scripts",
            apps: ["jellyfin", "paperless-ngx", "vaultwarden", "uptime-kuma"],
          }
        : null,
      system: s.online === false ? { ok: false, error: "host has not reported for 3 hours" } : systemOf(s),
      ignoredDisks: [],
      projects: workstation
        ? {
            ok: true,
            roots: [s.id === "atlas" ? ATLAS_ROOT : BOREALIS_ROOT],
            projects: projects.filter((p) => p.hostId === s.id),
          }
        : null,
      agentQueue: workstation ? { ok: true, jobs: queued, lanes: lanesOf(s.id), canMove: true } : null,
      llmThreads: workstation
        ? {
            ok: true,
            t3codeRunning: s.id === "atlas",
            recent: threadsOf(s.id),
            counts: [
              { source: "claude", total: 212, active24h: 6 },
              { source: "codex", total: 48, active24h: 1 },
              ...(s.id === "atlas" ? [{ source: "t3code" as const, total: 76, active24h: 3 }] : []),
            ],
            ...(s.id === "atlas" ? { timeline: timelineOf(s.id) } : {}),
          }
        : null,
      skills: workstation ? { ok: true, skills: skillsOf(s.id) } : null,
      agentConfig: workstation ? { ok: true, files: configFilesOf(s.id), truncated: false } : null,
      agentConfigView: workstation ? configViewOf(s.id) : null,
      terminals:
        s.id === "atlas"
          ? {
              ok: true,
              tools: [
                {
                  tool: "rex",
                  installed: true,
                  running: true,
                  sessions: [
                    { id: "s1", name: "api", cwd: `${ATLAS_ROOT}/ledger-api` },
                    { id: "s2", name: "web", cwd: `${ATLAS_ROOT}/acme-web` },
                  ],
                },
                { tool: "herdr", installed: false, running: false, sessions: [] },
              ],
            }
          : null,
      tailscale:
        s.online === false
          ? null
          : {
              ok: true,
              backendState: "Running",
              self: { hostname: s.id, ips: [`100.64.0.${10 + (hash(s.id) % 40)}`], online: true },
              peers: peers.filter((p) => p.hostname !== s.id),
            },
      containers:
        s.id === "borealis"
          ? {
              ok: true,
              engine: "docker",
              containers: [
                { id: "c1a2b3c4d5e6", name: "postgres", image: "postgres:17", state: "running", status: "Up 3 days" },
                { id: "f6e5d4c3b2a1", name: "redis", image: "redis:7", state: "running", status: "Up 3 days" },
                {
                  id: "0a1b2c3d4e5f",
                  name: "mailpit",
                  image: "axllent/mailpit",
                  state: "exited",
                  status: "Exited (0) 2 hours ago",
                },
              ],
            }
          : null,
    };
    return [s.id, detail];
  }),
);

export const threadList: z.input<typeof ThreadList> = {
  threads: ["atlas", "borealis"].flatMap((h) => threadsOf(h).map((t) => ({ ...t, hostId: h, hostName: h }))),
  counts: [
    { hostId: "atlas", source: "claude", total: 212, active24h: 6 },
    { hostId: "atlas", source: "codex", total: 48, active24h: 1 },
    { hostId: "atlas", source: "t3code", total: 76, active24h: 3 },
    { hostId: "borealis", source: "claude", total: 131, active24h: 2 },
    { hostId: "borealis", source: "codex", total: 30, active24h: 0 },
  ],
  timelines: [{ ...timelineOf("atlas"), hostId: "atlas", hostName: "atlas", error: null }],
};

export const queueList: z.input<typeof QueueList> = {
  jobs: ["atlas", "borealis"].flatMap((h) => jobsOf(h).map((j) => ({ ...j, hostId: h, hostName: h }))),
  lanes: ["atlas", "borealis"].flatMap((h) => lanesOf(h).map((l) => ({ ...l, hostId: h, hostName: h, canMove: true }))),
};

export const pairings: z.input<typeof PairingView>[] = [
  {
    id: "7a1e4c9b-2f5d-4c1a-9a55-0b6d1c2e3f40",
    code: "482913",
    hostname: "glade",
    os: "linux",
    osVersion: "Debian 12",
    arch: "aarch64",
    model: "Raspberry Pi 4 Model B Rev 1.4",
    sourceIp: "10.42.20.58",
    suggestedRoles: ["pi"],
    createdAt: ago(2 * MIN),
    expiresAt: ahead(8 * MIN),
    ageSec: 120,
  },
];

export const unmonitored: z.input<typeof UnmonitoredList> = {
  items: [
    {
      key: "tailscale:glade",
      name: "glade",
      sources: ["tailscale", "kea"],
      addresses: ["10.42.20.58", "100.64.0.21"],
      macs: ["02:00:5e:10:00:58"],
      os: "linux",
      kind: "candidate",
      suggestedRoles: ["pi"],
      installCommand: "curl -fsSL https://hub.example.com/install.sh | sh",
    },
    {
      key: "kea:02:00:5e:10:00:77",
      name: "smart-plug-desk",
      sources: ["kea"],
      addresses: ["10.42.30.77"],
      macs: ["02:00:5e:10:00:77"],
      os: null,
      kind: "device",
      suggestedRoles: [],
      installCommand: null,
    },
  ],
};
