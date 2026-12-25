// Posts realistic fake daemon reports for three hosts so the UI has data in development.
// Usage: pnpm --filter @overwatch/hub fake-daemon [--once]   (HUB_URL defaults to http://localhost:8787)
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { z } from "zod";
import { AgentJob, DaemonReport, EnrolHostResponse, type Project } from "@overwatch/protocol";

const hub = process.env.HUB_URL ?? "http://localhost:8787";
// Next to the hub's dev database, whatever directory this runs from.
const tokenFile = process.env.FAKE_TOKENS ?? fileURLToPath(new URL("../.data/fake-tokens.json", import.meta.url));
const Tokens = z.record(z.string(), z.string());

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const day = 86_400_000;
const GB = 1_000_000_000;
// One agent-heavy queue entry; waiting entries can be reordered.
const job = (
  id: number,
  title: string,
  lane: string,
  state: string,
  over: Partial<z.infer<typeof AgentJob>> = {},
): z.infer<typeof AgentJob> => ({
  id,
  title,
  // agent-heavy sends "" as the project of a lease.
  project: lane === "default" ? "overwatch" : "",
  branch: null,
  state,
  phase: { queued: "Waiting for lane capacity", running: "Running", held: "Held" }[state] ?? "Done",
  lane,
  kind: "command",
  canReorder: state === "queued",
  submittedAt: iso(300_000 + id * 1000),
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  peakMemoryBytes: null,
  cpuSeconds: null,
  ...over,
});
const wobble = (base: number, amp: number) => Math.max(0, Math.min(100, base + (Math.random() - 0.5) * amp));

type Fake = {
  name: string;
  roles: ("workstation" | "server" | "pve" | "pi" | "k3s")[];
  executor: boolean;
  build: (tick: number) => DaemonReport;
};

const hour = 3_600_000;
// Spans as [hours ago it started, minutes long, status]; a span ending in the future is cut to now.
const fakeSpans = (spans: [number, number, string][]) =>
  spans.map(([agoH, mins, status]) => {
    const start = Date.now() - agoH * hour;
    return {
      start: new Date(start).toISOString(),
      end: new Date(Math.min(Date.now(), start + mins * 60_000)).toISOString(),
      turns: Math.max(1, Math.round(mins / 6)),
      status: z.enum(["completed", "running", "stopped", "failed"]).parse(status),
    };
  });
const lane = (
  id: string,
  title: string,
  project: string,
  spans: [number, number, string][],
  more: { fork?: boolean; subagents?: [number, [number, number, string][]] } = {},
) => ({
  id,
  title,
  project,
  provider: "claudeAgent",
  fork: more.fork ?? false,
  spans: fakeSpans(spans),
  ...(more.subagents ? { subagents: { count: more.subagents[0], spans: fakeSpans(more.subagents[1]) } } : {}),
});
const fakeTimeline = () => ({
  since: iso(7 * day),
  threads: [
    lane(
      "t-1",
      "Overwatch hub server",
      "/Users/dev/code/homelab/overwatch",
      [
        [20, 90, "completed"],
        [14, 45, "completed"],
        [9, 120, "failed"],
        [5, 80, "completed"],
        [1.5, 120, "running"],
      ],
      {
        subagents: [
          5,
          [
            [8.5, 25, "completed"],
            [3.2, 30, "failed"],
            [1, 60, "running"],
          ],
        ],
      },
    ),
    lane("t-1b", "Overwatch hub server, other approach", "/Users/dev/code/homelab/overwatch", [[7, 50, "completed"]], {
      fork: true,
    }),
    lane("t-2", "Pi cluster OS upgrade", "/Users/dev/code/homelab/pi-cluster", [
      [30, 60, "completed"],
      [18, 200, "completed"],
      [6, 40, "stopped"],
    ]),
    lane("t-3", "Garden sensor dashboard", "/Users/dev/code/garden", [
      [60, 300, "completed"],
      [11, 30, "completed"],
    ]),
  ],
});

const hostInfo = (hostname: string, o: Partial<DaemonReport["host"]>): DaemonReport["host"] => ({
  hostname,
  os: "linux",
  osVersion: "Debian 13",
  kernel: "6.12",
  arch: "aarch64",
  model: null,
  cpuCount: 4,
  memTotalBytes: 8 * GB,
  bootTime: iso(12 * day),
  daemonVersion: "0.1.0-fake",
  reportIntervalSec: 15,
  roles: [],
  ...o,
});

type Sys = Extract<NonNullable<DaemonReport["system"]>, { ok: true }>;
const system = (
  tick: number,
  o: {
    cpu: number;
    memGb: number;
    diskPct: number;
    temp: number;
    throttled: number | null;
    imagePct?: number;
    gpu?: number;
  },
): Sys => ({
  ok: true as const,
  cpuPercent: wobble(o.cpu, 20),
  perCorePercent: [wobble(o.cpu, 30), wobble(o.cpu, 30), wobble(o.cpu, 30), wobble(o.cpu, 30)],
  load: [o.cpu / 50, o.cpu / 60, o.cpu / 70],
  memUsedBytes: Math.round(o.memGb * GB),
  swapUsedBytes: 0,
  swapTotalBytes: 2 * GB,
  disks: [
    { mount: "/", fs: "ext4", totalBytes: 100 * GB, usedBytes: Math.round(o.diskPct * GB) },
    // A mounted installer image: always nearly full, the case "ignore volume" exists for.
    ...(o.imagePct === undefined
      ? []
      : [{ mount: "/Volumes/Installer", fs: "apfs", totalBytes: GB, usedBytes: Math.round((o.imagePct / 100) * GB) }]),
  ],
  net: [{ iface: "eth0", rxBytesTotal: 1_000_000 * (tick + 1) * 40, txBytesTotal: 1_000_000 * (tick + 1) * 12 }],
  temperaturesC: [{ label: "cpu", celsius: o.temp + Math.random() * 3 }],
  topProcesses: [{ pid: 1, name: "init", cpuPercent: 0.1, memBytes: 12_000_000 }],
  piThrottled: o.throttled,
  // An Apple Silicon GPU: utilisation and in-use memory, no separate VRAM total or temperature.
  ...(o.gpu === undefined
    ? {}
    : {
        gpus: [
          {
            index: 0,
            name: "Apple M2 Pro",
            utilPercent: wobble(o.gpu, 30),
            memUsedBytes: Math.round(2.4 * GB),
            memTotalBytes: null,
            tempC: null,
          },
        ],
      }),
});

type Git = NonNullable<z.infer<typeof Project>["git"]>;
const git = (o: Partial<Git>): Git => ({ ...gitBase(), ...o });
// Cloned on two machines, so its page has more than one place to show.
const overwatchRemote = [{ name: "origin", url: "ssh://forgejo@git.example.net/Projects/overwatch.git" }];
function gitBase(): Git {
  return {
    branch: "main",
    head: "a1b2c3d",
    lastCommitAt: iso(2 * day),
    lastCommitSubject: "wip",
    remotes: [{ name: "origin", url: "ssh://forgejo@git.example.net/Projects/x.git" }],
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
}

// 35 days of daily usage over 3 models and 4 projects (the daemon resends its rolling window every report).
// A few recent requests per report; ids repeat across reports on purpose (the hub ignores what it has).
function fakeTraces() {
  const tools = [["Bash"], ["Read", "Edit"], [], ["mcp__t3-code__t3_background_wait"], ["Bash", "Bash", "Read"]];
  return Array.from({ length: 12 }, (_, i) => {
    const minute = Math.floor(Date.now() / 60_000) - i * 3;
    return {
      id: (minute * 7919 + i).toString(16).padStart(16, "0").slice(-16),
      at: new Date(minute * 60_000).toISOString(),
      source: i % 4 === 3 ? ("codex" as const) : ("claude" as const),
      session: i < 6 ? "session-a" : "session-b",
      project: i % 3 === 0 ? "/Users/dev/code/side-quest" : "/Users/dev/code/homelab/overwatch",
      model: i % 4 === 3 ? "gpt-5-codex" : i % 2 ? "claude-sonnet-5-5" : "claude-opus-5-5",
      inputTokens: 3 + i,
      outputTokens: 400 + i * 37,
      cacheReadTokens: 120_000 + i * 1000,
      cacheWriteTokens: 800,
      // Codex logs carry no tool calls.
      tools: i % 4 === 3 ? [] : (tools[i % tools.length] ?? []),
    };
  });
}

function fakeUsage(): NonNullable<DaemonReport["llmUsage"]> {
  const models = [
    { source: "claude" as const, model: "claude-opus-5-5", scale: 1 },
    { source: "claude" as const, model: "claude-sonnet-5-5", scale: 0.6 },
    { source: "codex" as const, model: "gpt-5-codex", scale: 0.3 }, // no known price: shown as tokens only
  ];
  const projects = [
    "/Users/dev/code/homelab/overwatch",
    "/Users/dev/code/side-quest",
    "/Users/dev/code/old-experiment",
    null,
  ];
  const days: Extract<NonNullable<DaemonReport["llmUsage"]>, { ok: true }>["days"] = [];
  for (let d = 34; d >= 0; d--) {
    const date = new Date(Date.now() - d * 86_400_000).toLocaleDateString("en-CA");
    const weekend = [0, 6].includes(new Date(Date.now() - d * 86_400_000).getDay());
    models.forEach((m, mi) =>
      projects.forEach((project, pi) => {
        const wave = 0.6 + 0.4 * Math.sin((d + mi * 3 + pi) / 3) + (d < 10 ? 0.8 : 0); // busier lately
        const base = (weekend ? 0.3 : 1) * wave * m.scale * (pi === 0 ? 2 : 1);
        if (base < 0.15) return;
        days.push({
          date,
          source: m.source,
          model: m.model,
          project,
          inputTokens: Math.round(base * 180_000),
          outputTokens: Math.round(base * 60_000),
          cacheReadTokens: Math.round(base * 4_000_000),
          cacheWriteTokens: Math.round(base * 300_000),
          sessions: Math.max(1, Math.round(base * 4)),
        });
      }),
    );
  }
  const today = new Date().toLocaleDateString("en-CA");
  const skills = [
    { date: today, skill: "review", count: 12 },
    { date: today, skill: "compact", count: 3 }, // a built-in command: not a skill, ignored by the page
  ];
  return { ok: true, windowDays: 35, days, skills };
}

// Agent config fingerprints (hashes only, as the daemon sends them). `studio` holds an older CLAUDE.md and lacks
// one rules file, so the drift item and the host page rows have something to show.
const hash = (c: string) => c.repeat(64);
const agentConfig = (older: boolean): DaemonReport["agentConfig"] => ({
  ok: true,
  truncated: false,
  files: [
    {
      path: "~/.claude/CLAUDE.md",
      sha256: hash(older ? "1" : "a"),
      size: 2048,
      modifiedAt: iso((older ? 9 : 1) * day),
    },
    { path: "~/.codex/agents/shared.md", sha256: hash("b"), size: 4096, modifiedAt: iso(3 * day) },
    ...(older
      ? []
      : [{ path: "~/.codex/agents/task-cleanup.md", sha256: hash("c"), size: 900, modifiedAt: iso(2 * day) }]),
  ],
});

const mac: Fake = {
  name: "mbp",
  roles: ["workstation"],
  executor: false,
  build: (tick) => ({
    protocol: 1,
    sentAt: new Date().toISOString(),
    host: hostInfo("mbp", {
      os: "macos",
      osVersion: "27.2",
      kernel: "Darwin 27.2.0",
      model: "Mac16,1",
      cpuCount: 12,
      memTotalBytes: 36 * GB,
      roles: ["workstation"],
    }),
    system: system(tick, { cpu: 25, memGb: 22, diskPct: 61, temp: 48, throttled: null, imagePct: 98, gpu: 40 }),
    llmUsage: { ...fakeUsage(), traces: fakeTraces() },
    projects: {
      ok: true,
      roots: ["~/code"],
      projects: [
        {
          path: "/Users/dev/code/homelab/overwatch",
          name: "overwatch",
          kind: "git",
          markers: ["node", "rust"],
          lastModified: iso(0.1 * day),
          git: git({
            modified: 4,
            untracked: 2,
            branch: "feat/mvp",
            ahead: 3,
            remotes: overwatchRemote,
            worktrees: [
              "/Users/dev/.t3/worktrees/overwatch/t3-1a2b3c4d",
              "/Users/dev/.t3/worktrees/overwatch/t3-5e6f7a8b",
            ],
            mainWorktree: "/Users/dev/code/homelab/overwatch",
          }),
        },
        // Agent worktrees of the repository above.
        ...["/Users/dev/.t3/worktrees/overwatch/t3-1a2b3c4d", "/Users/dev/.t3/worktrees/overwatch/t3-5e6f7a8b"].map(
          (path, i) => ({
            path,
            name: path.split("/").at(-1) ?? path,
            kind: "git" as const,
            markers: ["node", "rust"],
            lastModified: iso((i + 1) * day),
            git: git({
              branch: i ? "fix/storage" : "feat/projects-by-repo",
              untracked: i ? 0 : 1,
              worktrees: [
                "/Users/dev/code/homelab/overwatch",
                ...[
                  "/Users/dev/.t3/worktrees/overwatch/t3-1a2b3c4d",
                  "/Users/dev/.t3/worktrees/overwatch/t3-5e6f7a8b",
                ].filter((w) => w !== path),
              ],
              mainWorktree: "/Users/dev/code/homelab/overwatch",
            }),
          }),
        ),
        {
          path: "/Users/dev/code/old-experiment",
          name: "old-experiment",
          kind: "git",
          markers: ["node"],
          lastModified: iso(9 * day),
          git: git({ modified: 7, remotes: [], upstream: null, head: "ffee001", lastCommitAt: iso(40 * day) }),
        },
        {
          path: "/Users/dev/code/side-quest",
          name: "side-quest",
          kind: "git",
          markers: ["python"],
          lastModified: iso(3 * day),
          git: git({
            unpushedBranches: ["spike/parser", "fix/typo"],
            localBranches: 3,
            remotes: [{ name: "origin", url: "git@github.com:dev/side-quest.git" }],
          }),
        },
        {
          path: "/Users/dev/code/scratch-notes",
          name: "scratch-notes",
          kind: "plain",
          markers: [],
          lastModified: iso(20 * day),
          git: null,
        },
      ],
    },
    agentQueue: {
      ok: true,
      canMove: true,
      lanes: [
        { name: "qa", label: "QA", concurrency: 1, running: 0, held: 1, waiting: 1 },
        { name: "default", label: "Default", concurrency: 2, running: 1, held: 0, waiting: 2 },
        { name: "coderabbit", label: "CodeRabbit", concurrency: 1, running: 0, held: 1, waiting: 3 },
      ],
      jobs: [
        job(41, "hub tests", "default", "running", {
          startedAt: iso(240_000),
          peakMemoryBytes: 2 * GB,
          cpuSeconds: 33,
        }),
        job(43, "web build", "default", "queued", { queuePosition: 1 }),
        job(44, "e2e suite", "default", "queued", { queuePosition: 2 }),
        job(40, "web build", "default", "done", {
          startedAt: iso(3_500_000),
          finishedAt: iso(3_300_000),
          exitCode: 1,
          peakMemoryBytes: 3 * GB,
          cpuSeconds: 120,
        }),
        job(50, "#1913 user-stories", "coderabbit", "held", { kind: "lease", startedAt: iso(1_200_000) }),
        job(51, "#1906 manager", "coderabbit", "queued", { kind: "lease", queuePosition: 3 }),
        job(52, "#1903 manager", "coderabbit", "queued", { kind: "lease", queuePosition: 4 }),
        job(53, "#1905 manager", "coderabbit", "queued", { kind: "lease", queuePosition: 5 }),
        job(60, "QA US-DEV-01", "qa", "held", { kind: "lease", startedAt: iso(900_000) }),
        job(61, "QA install/operate", "qa", "queued", { kind: "lease", queuePosition: 6 }),
      ],
    },
    llmThreads: {
      ok: true,
      t3codeRunning: true,
      timeline: fakeTimeline(),
      recent: [
        {
          source: "t3code",
          id: "t-1",
          title: "Overwatch hub server",
          project: "/Users/dev/code/homelab/overwatch",
          provider: "claude",
          createdAt: iso(2 * day),
          updatedAt: iso(0.01 * day),
          archived: false,
        },
        {
          source: "claude",
          id: "c-9",
          title: "old experiment cleanup",
          project: "old-experiment",
          provider: "claude",
          createdAt: iso(10 * day),
          updatedAt: iso(5 * day),
          archived: false,
        },
      ],
      counts: [
        { source: "t3code", total: 120, active24h: 6 },
        { source: "claude", total: 340, active24h: 11 },
        { source: "codex", total: 80, active24h: 0 },
      ],
    },
    skills: {
      ok: true,
      skills: [
        {
          name: "review",
          description: "Review a branch",
          path: "/Users/dev/.claude/skills/review",
          scope: "claude",
          realPath: "/Users/dev/.agents/skills/review",
          state: "on",
        },
        {
          name: "review",
          description: "Review a branch",
          path: "/Users/dev/.codex/skills/review",
          scope: "codex",
          realPath: "/Users/dev/.codex/skills/review",
        },
        {
          name: "homelab",
          description: "Homelab map",
          path: "/Users/dev/.claude/skills/homelab",
          scope: "claude",
          realPath: "/Users/dev/.claude/skills/homelab",
          state: "user-invocable-only",
        },
        {
          name: "frontend-design",
          description: "Distinctive frontend interfaces",
          path: "/Users/dev/.claude/plugins/cache/official/frontend-design/1.1.1/skills/frontend-design",
          scope: "plugin",
          realPath: "/Users/dev/.claude/plugins/cache/official/frontend-design/1.1.1/skills/frontend-design",
          plugin: "frontend-design@official",
          pluginEnabled: false,
        },
      ],
    },
    tailscale: {
      ok: true,
      backendState: "Running",
      self: { hostname: "mbp", ips: ["100.64.0.2"], online: true },
      peers: [{ hostname: "vega", ips: ["100.64.0.3"], os: "linux", online: true, lastSeen: null, exitNode: false }],
    },
    agentConfig: agentConfig(false),
    security: {
      ok: true,
      checks: [
        { id: "ssh-key-passphrase", state: "bad", items: ["~/.ssh/old-server", "~/.ssh/backup"] },
        { id: "github-token", state: "ok", items: [] },
        { id: "agent-secrets", state: "bad", items: ["~/.ssh"] },
      ],
    },
    containers: {
      ok: true,
      engine: "orbstack",
      containers: [{ id: "abc", name: "pg", image: "postgres:17", state: "running", status: "Up 3 days" }],
    },
  }),
};

const studio: Fake = {
  name: "studio",
  roles: ["workstation"],
  executor: false,
  build: (tick) => ({
    protocol: 1,
    sentAt: new Date().toISOString(),
    host: hostInfo("studio", { os: "macos", osVersion: "27.2", model: "Mac15,14", roles: ["workstation"] }),
    system: system(tick, { cpu: 8, memGb: 12, diskPct: 35, temp: 40, throttled: null }),
    projects: {
      ok: true,
      roots: ["~/code"],
      projects: [
        {
          path: "/Users/dev/code/overwatch",
          name: "overwatch",
          kind: "git",
          markers: ["node", "rust"],
          lastModified: iso(3 * day),
          git: git({
            behind: 6,
            remotes: overwatchRemote,
            lastCommitAt: iso(3 * day),
            lastCommitSubject: "docs: spec",
          }),
        },
      ],
    },
    skills: {
      ok: true,
      skills: [
        {
          name: "review",
          description: "Review a branch",
          path: "/Users/dev/.claude/skills/review",
          scope: "claude",
          realPath: "/Users/dev/.claude/skills/review",
          state: "on",
        },
      ],
    },
    agentConfig: agentConfig(true),
    security: {
      ok: true,
      checks: [
        { id: "ssh-password", state: "bad", items: ["PasswordAuthentication yes"] },
        { id: "patches", state: "ok", items: [] },
        { id: "open-ports", state: "unknown", items: ["/proc/net/tcp: permission denied"] },
      ],
    },
  }),
};

const vega: Fake = {
  name: "vega",
  roles: ["pi", "k3s"],
  executor: false,
  build: (tick) => ({
    protocol: 1,
    sentAt: new Date().toISOString(),
    host: hostInfo("vega", {
      model: "Raspberry Pi 5 Model B Rev 1.0",
      roles: ["pi", "k3s"],
      collectors: ["system", "containers", "osUpdates"],
    }),
    system: system(tick, { cpu: 18, memGb: 3.1, diskPct: 88, temp: 61, throttled: 0x50005 }),
    containers: { ok: false, error: "docker not installed" },
    osUpdates: {
      ok: true,
      checkedAt: iso(hour),
      pending: 42,
      security: 12,
      removes: ["libcamera0.7"],
      refreshError: null,
      packages: { adduser: "3.152", "libssl3t64:arm64": "3.5.1-1", openssl: "3.5.1-1", "nvme-cli": "2.13-2" },
    },
  }),
};

const lyra: Fake = {
  name: "lyra",
  roles: ["pi", "k3s"],
  executor: false,
  build: (tick) => ({
    protocol: 1,
    sentAt: new Date().toISOString(),
    host: hostInfo("lyra", {
      model: "Raspberry Pi 5 Model B Rev 1.0",
      roles: ["pi", "k3s"],
      collectors: ["system", "osUpdates"],
    }),
    system: system(tick, { cpu: 9, memGb: 2.2, diskPct: 31, temp: 48, throttled: 0 }),
    osUpdates: {
      ok: true,
      checkedAt: iso(2 * hour),
      pending: 3,
      security: 0,
      removes: [],
      refreshError: "E: Failed to fetch http://deb.debian.org/debian/dists/trixie/InRelease",
      packages: { adduser: "3.152", "libssl3t64:arm64": "3.5.4-1~deb13u1", openssl: "3.5.4-1~deb13u1" },
    },
  }),
};

// Containers with updates waiting, one that is current, and one that could not be checked.
const guestUpdate = (
  vmid: number,
  o: { pending?: number; security?: number; app?: [slug: string, version: string, repo: string]; error?: string } = {},
) => ({
  vmid,
  os: o.error
    ? null
    : {
        id: "debian",
        pending: o.pending ?? 0,
        security: o.security ?? 0,
        listsAt: iso(3 * day),
        rebootRequired: (o.pending ?? 0) > 50,
      },
  app: o.app ? { slug: o.app[0], version: o.app[1], repo: o.app[2] } : null,
  error: o.error ?? null,
});

const pve: Fake = {
  name: "pve-local",
  roles: ["pve", "server"],
  executor: true,
  build: (tick) => ({
    protocol: 1,
    sentAt: new Date().toISOString(),
    host: hostInfo("pve-local", {
      arch: "x86_64",
      cpuCount: 8,
      memTotalBytes: 32 * GB,
      roles: ["pve", "server"],
      model: null,
      daemonVersion: "0.1.5",
    }),
    system: {
      ...system(tick, { cpu: 12, memGb: 14, diskPct: 40, temp: 52, throttled: null }),
      addresses: ["10.100.40.15/24"],
    },
    guestUpdates: {
      ok: true,
      checkedAt: iso(600_000),
      guests: [
        // Invented: seed data goes to the public repository.
        guestUpdate(641, { app: ["linkding", "1.0.0", "demo/linkding"] }),
        guestUpdate(642),
        guestUpdate(643, { app: ["grafana", "1.34.3", "demo/grafana"] }),
        guestUpdate(644, { error: "apt lists are missing in the container" }),
        guestUpdate(645),
        guestUpdate(646, { pending: 1, security: 1, app: ["recipes", "0.22.1", "demo/recipes"] }),
        guestUpdate(647, { pending: 30, security: 9, app: ["jellyfin", "2.4.0", "demo/jellyfin"] }),
        guestUpdate(648, { pending: 4, app: ["actualbudget", "0.70.0", "demo/actualbudget"] }),
      ],
    },
    skills: { ok: false, error: "no skills directories" },
    executorCatalog: {
      ok: true,
      scriptsDir: "/usr/local/community-scripts",
      apps: ["actualbudget", "grafana", "homeassistant", "jellyfin", "linkding"],
    },
  }),
};

async function post(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> },
) {
  const res = await fetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body ? { body: init.body } : {}),
  });
  if (res.status === 401)
    throw new Error(
      `${init.method} ${url} -> 401: the stored fake token is stale (the hub database was reset or replaced). Delete ${tokenFile} and the dev database (apps/hub/.data/dev.sqlite) together, then restart.`,
    );
  if (!res.ok) throw new Error(`${init.method} ${url} -> ${res.status} ${await res.text()}`);
  return res;
}

async function tokensFor(fakes: Fake[]): Promise<Record<string, string>> {
  const known = existsSync(tokenFile) ? Tokens.parse(JSON.parse(readFileSync(tokenFile, "utf8"))) : {};
  for (const f of fakes) {
    if (known[f.name]) continue;
    const res = await fetch(`${hub}/api/hosts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: f.name, roles: f.roles, executor: f.executor }),
    });
    if (!res.ok)
      throw new Error(
        `enrol ${f.name} failed (${res.status}): ${await res.text()}. If the DB was kept but ${tokenFile} was deleted, remove apps/hub/.data/dev.sqlite too.`,
      );
    known[f.name] = EnrolHostResponse.parse(await res.json()).token;
  }
  mkdirSync(dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, JSON.stringify(known), { mode: 0o600 });
  return known;
}

const fakes = [mac, studio, vega, lyra, pve];
// Wait for the hub (pnpm dev starts both at once).
for (let i = 0; i < 60; i++) {
  if (
    await fetch(`${hub}/api/health`).then(
      (r) => r.ok,
      () => false,
    )
  )
    break;
  if (i === 59) throw new Error(`hub at ${hub} did not come up`);
  await new Promise((r) => setTimeout(r, 1000));
}
const tokens = await tokensFor(fakes);
const once = process.argv.includes("--once");
for (let tick = 0; ; tick++) {
  for (const f of fakes) {
    const report = DaemonReport.parse(f.build(tick)); // never send a report the contract would reject
    await post(`${hub}/api/daemon/v1/report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        authorization: `Bearer ${tokens[f.name]}`,
      },
      body: new Uint8Array(
        gzipSync(
          JSON.stringify({
            ...report,
            exampleCollector: { ticks: tick, note: "generic section demo", nested: { ok: true } },
          }),
        ),
      ),
    });
  }
  console.log(`tick ${tick}: posted ${fakes.length} reports to ${hub}`);
  if (once) break;
  await new Promise((r) => setTimeout(r, 15_000));
}
