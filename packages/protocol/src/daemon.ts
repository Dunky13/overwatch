// Daemon → hub report contract (v1). The Rust daemon serialises exactly these shapes.
// Every collector section is optional: absent = collector disabled or tool not installed.
// A collector that ran but failed reports { ok: false, error } so the UI can show why.
import { z } from "zod";

const iso = z.iso.datetime({ offset: true });

const collectorError = z.object({ ok: z.literal(false), error: z.string() });
const ok = <T extends z.ZodRawShape>(shape: T) => z.object({ ok: z.literal(true), ...shape });
const section = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion("ok", [ok(shape), collectorError]);

export const HostInfo = z.object({
  hostname: z.string().min(1),
  os: z.enum(["macos", "linux"]),
  osVersion: z.string(),
  kernel: z.string(),
  arch: z.string(),
  // Model hint, e.g. "Raspberry Pi 5 Model B Rev 1.0" from /proc/device-tree/model, or "Mac16,1".
  model: z.string().nullable(),
  cpuCount: z.number().int().positive(),
  memTotalBytes: z.number().int().nonnegative(),
  bootTime: iso,
  daemonVersion: z.string(),
  roles: z.array(z.enum(["workstation", "server", "pve", "pi", "k3s"])),
  // Collector names this daemon runs; optional so older daemons stay valid.
  collectors: z.array(z.string()).optional(),
  // The daemon's `system` interval; the hub marks a host silent after 3 missed intervals.
  reportIntervalSec: z.number().int().positive().optional(),
  // False: the machine does not update its daemon by itself. Daemons before 0.1.6 do not say.
  autoUpdate: z.boolean().optional(),
});

export const SystemDisk = z.object({
  mount: z.string(),
  fs: z.string(),
  totalBytes: z.number().int().nonnegative(),
  usedBytes: z.number().int().nonnegative(),
});
export type SystemDisk = z.infer<typeof SystemDisk>;

export const SystemSample = section({
  cpuPercent: z.number().min(0).max(100),
  perCorePercent: z.array(z.number().min(0).max(100)),
  load: z.tuple([z.number(), z.number(), z.number()]),
  memUsedBytes: z.number().int().nonnegative(),
  swapUsedBytes: z.number().int().nonnegative(),
  swapTotalBytes: z.number().int().nonnegative(),
  disks: z.array(SystemDisk),
  // IPv4 addresses with prefix ("10.100.40.15/24") of interfaces that are up: which networks this host can send a
  // Wake-on-LAN packet on. Absent from daemons before 0.1.5.
  addresses: z.array(z.cidrv4()).optional(),
  net: z.array(
    z.object({
      iface: z.string(),
      rxBytesTotal: z.number().int().nonnegative(),
      txBytesTotal: z.number().int().nonnegative(),
    }),
  ),
  temperaturesC: z.array(z.object({ label: z.string(), celsius: z.number() })),
  topProcesses: z.array(
    z.object({
      pid: z.number().int(),
      name: z.string(),
      cpuPercent: z.number(),
      memBytes: z.number().int().nonnegative(),
    }),
  ),
  // Raspberry Pi only: `vcgencmd get_throttled` bitmask, null elsewhere.
  piThrottled: z.number().int().nullable(),
  // Absent on hosts without a readable GPU and from older daemons. Apple Silicon has no separate VRAM total.
  gpus: z
    .array(
      z.object({
        // Position in the tool's own listing; tells identical cards apart.
        index: z.number().int().nonnegative(),
        name: z.string(),
        utilPercent: z.number().min(0).max(100).nullable(),
        memUsedBytes: z.number().int().nonnegative().nullable(),
        memTotalBytes: z.number().int().nonnegative().nullable(),
        tempC: z.number().nullable(),
      }),
    )
    .optional(),
  // A GPU tool is installed but failed (driver mismatch, card off the bus); absent when all is well or no GPU.
  gpuError: z.string().optional(),
});

export const ProjectKind = z.enum(["git", "plain"]);

export const Project = z.object({
  path: z.string(),
  name: z.string(),
  kind: ProjectKind,
  // Detected stack markers: "node", "rust", "go", "python", "docker", "nix", "terraform", ...
  markers: z.array(z.string()),
  lastModified: iso,
  git: z
    .object({
      branch: z.string().nullable(), // null = detached HEAD
      head: z.string().nullable(), // null = no commits yet
      lastCommitAt: iso.nullable(),
      lastCommitSubject: z.string().nullable(),
      remotes: z.array(z.object({ name: z.string(), url: z.string() })),
      upstream: z.string().nullable(),
      ahead: z.number().int().nonnegative(),
      behind: z.number().int().nonnegative(),
      staged: z.number().int().nonnegative(),
      modified: z.number().int().nonnegative(),
      untracked: z.number().int().nonnegative(),
      stashes: z.number().int().nonnegative(),
      localBranches: z.number().int().nonnegative(),
      unpushedBranches: z.array(z.string()),
      worktrees: z.array(z.string()),
      // Main checkout of the repository; absent from daemons before 0.1.1, null without linked worktrees.
      mainWorktree: z.string().nullable().optional(),
      latestTag: z.string().nullable(),
      // Commits per committer-date day, last 90 days, days with zero commits omitted.
      commitsByDay: z.array(z.object({ date: z.iso.date(), count: z.number().int().positive() })).optional(),
    })
    .nullable(),
});

export type Project = z.infer<typeof Project>;

/** The repository a checkout belongs to, as the path of its main checkout (itself when it has no worktrees). */
export const repoPath = (p: Pick<Project, "path" | "git">): string => {
  if (p.git?.mainWorktree) return p.git.mainWorktree;
  // shortcut: daemons before 0.1.1 do not name the main checkout. Git lists it first, so it is a linked
  // worktree's first sibling; the main checkout's own first sibling is a linked worktree, usually a longer path.
  const first = p.git?.worktrees[0];
  return first !== undefined && first.length < p.path.length ? first : p.path;
};

export const ProjectsSample = section({ roots: z.array(z.string()), projects: z.array(Project) });

/** Stopped on purpose: agent-heavy reports a cancelled job as done with the exit code of Ctrl-C. */
export const jobCancelled = (state: string, exitCode: number | null): boolean =>
  /cancel/i.test(state) || (state === "done" && exitCode === 130);

export const AgentJob = z.object({
  id: z.number().int(),
  title: z.string().nullable(),
  project: z.string().nullable(),
  branch: z.string().nullable(),
  state: z.string(),
  phase: z.string().nullable(),
  lane: z.string().nullable(),
  submittedAt: iso.nullable(),
  startedAt: iso.nullable(),
  finishedAt: iso.nullable(),
  exitCode: z.number().int().nullable(),
  peakMemoryBytes: z.number().int().nullable(),
  cpuSeconds: z.number().nullable(),
  // Added after 0.1.1: older daemons omit these. A lease holds a lane slot without running a process.
  kind: z.enum(["command", "lease"]).optional(),
  canReorder: z.boolean().optional(),
  // Position among all waiting entries, numbered across every lane (not per lane); absent unless waiting.
  queuePosition: z.number().int().optional(),
  priority: z.number().int().optional(),
});

export const AgentLane = z.object({
  name: z.string(),
  label: z.string(),
  // Null when agent-heavy reports no usable limit.
  concurrency: z.number().int().optional(),
  running: z.number().int(),
  held: z.number().int(),
  waiting: z.number().int(),
});

export const AgentQueueSample = section({
  // Raw passthrough of the stable subset of `agent-heavy status --json`.
  jobs: z.array(AgentJob),
  // Lanes (default, coderabbit, qa, ...); daemons before 0.1.2 omit them.
  lanes: z.array(AgentLane).optional(),
  // The installed agent-heavy has `move`, so entries can be reordered (probed by the daemon; absent: unknown).
  canMove: z.boolean().optional(),
});

// agent-heavy's own state buckets (internal/backend/inspection.go): running, paused and held occupy a slot,
// done, released, expired and dropped are finished, and any other state counts as waiting.
export const agentStateBucket = (state: string): "active" | "waiting" | "done" => {
  if (["running", "paused", "held"].includes(state)) return "active";
  if (["done", "released", "expired", "dropped"].includes(state)) return "done";
  return "waiting";
};

/** Waiting for its turn: agent-heavy's bucket also holds states it does not know, such as a failure or a cancellation. */
export const jobWaiting = (j: { state: string; finishedAt: string | null }): boolean =>
  !j.finishedAt && agentStateBucket(j.state) === "waiting" && !/fail|error|cancel/i.test(j.state);

export const LlmThread = z.object({
  source: z.enum(["t3code", "claude", "codex"]),
  id: z.string(),
  title: z.string().nullable(),
  project: z.string().nullable(), // project path or name when known
  provider: z.string().nullable(),
  createdAt: iso.nullable(),
  updatedAt: iso,
  archived: z.boolean(),
});

// When each T3 Code thread was working over the last week: its turns merged into spans (turns within 10 minutes
// join). One lane per thread the owner started; the turns of all subagents under it merge into one row. Absent from
// daemons without T3 Code and from older daemons.
const TimelineSpan = z.object({
  start: iso,
  end: iso,
  turns: z.number().int().positive(),
  // Worst outcome among the span's turns. An open turn in a thread quiet for hours reads as stopped.
  status: z.enum(["completed", "running", "stopped", "failed"]),
});
export const AgentTimeline = z.object({
  since: iso,
  threads: z.array(
    z.object({
      id: z.string(),
      title: z.string().nullable(),
      project: z.string().nullable(),
      provider: z.string().nullable(),
      // A fork of another of the owner's threads.
      fork: z.boolean(),
      spans: z.array(TimelineSpan),
      // Every subagent started under this thread, their turns merged.
      subagents: z.object({ count: z.number().int().positive(), spans: z.array(TimelineSpan) }).optional(),
    }),
  ),
  // Turn rows the daemon could not read.
  skippedTurns: z.number().int().positive().optional(),
});
export type AgentTimeline = z.infer<typeof AgentTimeline>;

const SAME_MS = 10 * 60_000;
/** T3 Code's agents leave a transcript as well: in its worktrees, or in the same folder while the thread worked. */
export const isT3Transcript = (
  t: Pick<z.infer<typeof LlmThread>, "source" | "project" | "updatedAt">,
  t3: z.infer<typeof AgentTimeline>["threads"],
): boolean => {
  if (t.source === "t3code") return false;
  const at = Date.parse(t.updatedAt);
  return (
    (t.project?.includes("/.t3/") ?? false) ||
    t3.some(
      (x) =>
        x.project === t.project &&
        [...x.spans, ...(x.subagents?.spans ?? [])].some(
          (s) => at > Date.parse(s.start) - SAME_MS && at < Date.parse(s.end) + SAME_MS,
        ),
    )
  );
};

export const LlmThreadsSample = section({
  t3codeRunning: z.boolean(),
  recent: z.array(LlmThread), // most recent N (default 200) across sources
  counts: z.array(
    z.object({
      source: LlmThread.shape.source,
      total: z.number().int().nonnegative(),
      active24h: z.number().int().nonnegative(),
    }),
  ),
  timeline: AgentTimeline.optional(),
  // Why the timeline could not be read (an older T3 Code schema, a locked database).
  timelineError: z.string().optional(),
});

// Claude Code skillOverrides values: on (default), name-only, user-invocable-only (shown as user-only), off.
export const SkillState = z.enum(["on", "name-only", "user-invocable-only", "off"]);
export const SkillName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const PluginId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}@[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);

export const Skill = z.object({
  name: z.string(),
  description: z.string().nullable(),
  path: z.string(),
  // Which agent ecosystem the skill directory belongs to.
  scope: z.enum(["claude", "agents", "codex", "plugin", "project"]),
  // For symlinked skills: resolved target, so duplicates across ecosystems can be grouped.
  realPath: z.string(),
  // Claude Code `skillOverrides` state, for skills in ~/.claude/skills (daemons before 0.1.1 omit it).
  state: SkillState.optional(),
  // Plugin skills: plugin id (`name@marketplace`) and whether `enabledPlugins` turns it on.
  plugin: z.string().optional(),
  pluginEnabled: z.boolean().optional(),
});


export const SkillsSample = section({ skills: z.array(Skill) });
export type SkillsSample = z.infer<typeof SkillsSample>;

export const TerminalSample = section({
  // rex / herdr: present when the binary is installed; sessions only when it answers.
  tools: z.array(
    z.object({
      tool: z.enum(["rex", "herdr"]),
      installed: z.boolean(),
      running: z.boolean(),
      sessions: z.array(z.object({ id: z.string(), name: z.string().nullable(), cwd: z.string().nullable() })),
    }),
  ),
});

export const TailscaleSample = section({
  backendState: z.string(),
  self: z.object({ hostname: z.string(), ips: z.array(z.string()), online: z.boolean() }),
  peers: z.array(
    z.object({
      hostname: z.string(),
      ips: z.array(z.string()),
      os: z.string(),
      online: z.boolean(),
      lastSeen: iso.nullable(),
      exitNode: z.boolean(),
    }),
  ),
});

export const ContainersSample = section({
  engine: z.enum(["docker", "podman", "orbstack"]),
  containers: z.array(
    z.object({ id: z.string(), name: z.string(), image: z.string(), state: z.string(), status: z.string() }),
  ),
});

// Token usage from local agent logs (Claude Code ~/.claude/projects/**.jsonl, Codex ~/.codex/sessions/**.jsonl).
// Rolling window: the daemon resends the last 35 days of daily aggregates; the hub upserts and keeps history.
export const LlmTrace = z.object({
  id: z.string().regex(/^[0-9a-f]{16}$/),
  at: iso,
  source: z.enum(["claude", "codex"]),
  session: z.string().max(200),
  project: z.string().max(1024).nullable(),
  model: z.string().max(200),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  // Tools the model called in this response (Claude Code only).
  tools: z.array(z.string().max(200)).max(100),
});
export type LlmTrace = z.infer<typeof LlmTrace>;

export const LlmUsageSample = section({
  windowDays: z.number().int().positive(),
  days: z.array(
    z.object({
      date: z.iso.date(), // host-local calendar day
      source: z.enum(["claude", "codex"]),
      model: z.string(),
      project: z.string().nullable(), // cwd / project path when known
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cacheReadTokens: z.number().int().nonnegative(),
      cacheWriteTokens: z.number().int().nonnegative(),
      sessions: z.number().int().nonnegative(),
    }),
  ),
  // Invocations per host-local day: Claude Code Skill tool calls and /name commands. Every slash command is
  // counted (built-ins too); the web matches names to known skills, so a built-in sharing a skill's name (e.g.
  // /review) counts toward that skill. Absent from daemons before 0.1.1.
  skills: z
    .array(z.object({ date: z.iso.date(), skill: z.string().max(200), count: z.number().int().positive() }))
    .optional(),
  // Model requests not yet acknowledged by the hub, oldest first, at most one batch per report. Metadata only: no
  // prompt or response text. Sent even when empty (the hub reads it as "capture is alive"). A record sent again
  // under a known id only updates its tool list, when longer. Absent from daemons without traces.
  traces: z.array(LlmTrace).max(5000).optional(),
  // Records the daemon's outbox cap dropped since the daemon started (the hub adds the increase within a run).
  tracesDropped: z.number().int().nonnegative().optional(),
  // Identifies the daemon run (its start time) that tracesDropped counts within.
  tracesRun: z.string().max(64).optional(),
});

// PVE executor hosts only: the apps available in the local community-scripts mirror ({scripts_dir}/ct/*.sh).
export const ExecutorCatalogSample = section({
  scriptsDir: z.string(),
  apps: z.array(z.string().regex(/^[a-z0-9-]+$/)),
});

// PVE executor hosts only: what is waiting to be updated inside the running LXC guests. Read-only: package lists are
// not refreshed, so `listsAt` says how old the counts are.
export const GuestUpdates = z.object({
  vmid: z.number().int().positive(),
  os: z
    .object({
      id: z.string().max(40),
      pending: z.number().int().nonnegative(),
      // Null where the distribution does not mark security updates (Alpine).
      security: z.number().int().nonnegative().nullable(),
      listsAt: iso.nullable(),
      rebootRequired: z.boolean(),
    })
    .nullable(),
  // The community-scripts app the guest was installed from. `repo` is null when the script does not follow the latest
  // GitHub release (pinned or prefixed versions, other forges).
  app: z
    .object({
      slug: z.string().regex(/^[a-z0-9-]+$/),
      version: z.string().max(80).nullable(),
      repo: z
        .string()
        .regex(/^[\w.-]+\/[\w.-]+$/)
        .nullable(),
    })
    .nullable(),
  error: z.string().max(500).nullable(),
});
export type GuestUpdates = z.infer<typeof GuestUpdates>;
export const GuestUpdatesSample = section({ checkedAt: iso, guests: z.array(GuestUpdates).max(500) });

// Packages waiting on a Raspberry Pi itself, and which ones the update removes. The daemon refreshes the package lists first;
// `refreshError` says why that did not work, and the rest then comes from old lists.
export const OsUpdates = z.object({
  checkedAt: iso,
  pending: z.number().int().nonnegative(),
  security: z.number().int().nonnegative(),
  removes: z.array(z.string()),
  refreshError: z.string().nullable(),
  // Every installed package with its version. Left out by daemons before 0.1.8.
  packages: z.record(z.string(), z.string()).optional(),
});
export const OsUpdatesSample = section(OsUpdates.shape);
export const OsUpdatesCheck = section(OsUpdates.omit({ packages: true }).shape);

// Fingerprints of the agent config files (rules, commands, agent prompts). Never content: paths start with `~/`
// when under the home folder.
export const AgentConfigFile = z.object({
  path: z.string(),
  // Null: the file could not be read, so it is neither the same nor different.
  sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  size: z.number().int().nonnegative(),
  modifiedAt: iso,
});
export const AgentConfigSample = section({ files: z.array(AgentConfigFile), truncated: z.boolean() });
export type AgentConfigSample = z.infer<typeof AgentConfigSample>;

// Security checks a machine ran on itself. `items` names what was found, or says why a check could not run. An id the hub
// does not know (newer daemon) is ignored.
export const SecuritySample = section({
  checks: z.array(z.object({ id: z.string(), state: z.enum(["ok", "bad", "unknown"]), items: z.array(z.string()) })),
});
export type SecuritySample = z.infer<typeof SecuritySample>;

export const DaemonReport = z.object({
  protocol: z.literal(1),
  sentAt: iso,
  host: HostInfo,
  system: SystemSample.optional(),
  projects: ProjectsSample.optional(),
  agentQueue: AgentQueueSample.optional(),
  llmThreads: LlmThreadsSample.optional(),
  skills: SkillsSample.optional(),
  agentConfig: AgentConfigSample.optional(),
  terminals: TerminalSample.optional(),
  tailscale: TailscaleSample.optional(),
  containers: ContainersSample.optional(),
  llmUsage: LlmUsageSample.optional(),
  executorCatalog: ExecutorCatalogSample.optional(),
  guestUpdates: GuestUpdatesSample.optional(),
  security: SecuritySample.optional(),
  osUpdates: OsUpdatesSample.optional(),
});
export type DaemonReport = z.infer<typeof DaemonReport>;

// ---- Executor jobs (hub → daemon, pulled). Only on daemons with executor.enabled = true, except `host.update`. ----
// Closed set of job kinds: the daemon never executes free-form commands.

// Sets Claude Code skillOverrides / enabledPlugins entries in ~/.claude/settings.json on one host ("on" removes
// the override). Delivered in the report response to that host only; never to the community-scripts executor.
export const SkillSettingsJob = z.object({
  kind: z.literal("skill-settings"),
  overrides: z.record(SkillName, SkillState),
  plugins: z.record(PluginId, z.boolean()),
});

// Reorders the waiting entries of one agent-heavy lane on one host: `order` is the desired order of all of them.
// Delivered in the report response to that host only, like skill-settings.
export const QueueOrderJob = z.object({
  kind: z.literal("queue-order"),
  lane: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  order: z.array(z.number().int().positive()).min(2).max(100),
});

export const Bridge = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,14}$/);
export const CommunityScriptJob = z.object({
  kind: z.literal("community-script.install"),
  // Slug of a script under the configured local mirror's ct/ dir; validated against /^[a-z0-9-]+$/.
  app: z.string().regex(/^[a-z0-9-]+$/),
  // Site convention: CTID LNN <-> 10.100.L.NN <-> 02:ab:cd:00:0L:NN on VLAN L (L 1..9, NN 04..99).
  // LNN: VLAN digit and host number; 00 to 03 are reserved in every subnet.
  ctid: z
    .number()
    .int()
    .min(104)
    .max(999)
    .refine((n) => n % 100 >= 4, "host numbers 00 to 03 are reserved"),
  hostname: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/),
  mac: z.string().regex(/^02:ab:cd:00:0[1-9]:\d{2}$/),
  // Where the container is plugged in. Without them the scripts use vmbr0 untagged, whatever the CTID says, so the hub
  // always sends both and only to daemons that understand them (0.1.5+).
  bridge: Bridge.optional(),
  vlan: z.number().int().min(1).max(9).optional(),
});

// Updates one LXC on the PVE host that runs it: `os` = its packages, `app` = the community-scripts app in it. The
// daemon first makes an `overwatch-preupdate-<unix time>` snapshot, and does nothing if that fails.
export const GuestUpdateScope = z.enum(["os", "app"]);
export const GuestUpdateJob = z.object({
  kind: z.literal("guest.update"),
  vmid: z.number().int().min(100).max(999_999_999),
  scope: GuestUpdateScope,
});

// A Raspberry Pi installs its own package updates, except the kernel of one that boots from the network. It takes no input: what runs is fixed in the
// daemon. A daemon accepts it only with the `pi` role in its own config and `[os_update] enabled` not switched off.
export const HostUpdateJob = z.object({ kind: z.literal("host.update") });

// Sends a Wake-on-LAN packet from a host on the device's own network. Delivered in the report response.
export const WakeJob = z.object({
  kind: z.literal("wake"),
  mac: z.string().regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/),
  broadcast: z.ipv4(),
});

export const ExecutorJob = z.object({
  id: z.string(),
  createdAt: iso,
  // The hub gives up on the job after this instant; the daemon must stop (and report failed) by then.
  deadline: iso.optional(),
  spec: z.discriminatedUnion("kind", [
    CommunityScriptJob,
    GuestUpdateJob,
    HostUpdateJob,
    SkillSettingsJob,
    QueueOrderJob,
    WakeJob,
  ]),
});
export type ExecutorJob = z.infer<typeof ExecutorJob>;

export const ExecutorJobResult = z.object({
  jobId: z.string(),
  status: z.enum(["running", "succeeded", "failed"]),
  exitCode: z.number().int().nullable(),
  // Tail of combined output, capped at 64 KiB by the daemon.
  logTail: z.string(),
  finishedAt: iso.nullable(),
});
export type ExecutorJobResult = z.infer<typeof ExecutorJobResult>;

// ---- Report response + self-update (spec section 5) ----

export const ReportResponse = z.object({
  updateAvailable: z.boolean(),
  // The owner pressed "Update now": skip the wait between update checks. Daemons before 0.1.6 ignore it.
  updateNow: z.boolean().optional(),
  // A pending skill-settings, queue-order or wake job for this host, if any (older daemons ignore it).
  job: ExecutorJob.optional(),
});
export type ReportResponse = z.infer<typeof ReportResponse>;

export const DaemonTarget = z.enum([
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-unknown-linux-musl",
  "aarch64-unknown-linux-musl",
]);

export const DaemonUpdate = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  // Base64 ed25519 signature over the release statement
  // `overwatchd-release-v1\n{version}\n{target}\n{sha256}\n` (binds version + target, so a
  // hostile hub cannot relabel an old or foreign-arch binary). The daemon rebuilds the statement
  // from its own target, the offered version and the sha256 it computed, then verifies.
  signature: z.string().min(1),
  // Hub-relative download path for the binary.
  path: z.string().startsWith("/api/daemon/v1/"),
});
export type DaemonUpdate = z.infer<typeof DaemonUpdate>;

export const ReleaseManifest = z.object({
  version: DaemonUpdate.shape.version,
  targets: z.partialRecord(DaemonTarget, z.object({ file: z.string(), sha256: DaemonUpdate.shape.sha256 })),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifest>;

// ---- Discovery + pairing (spec section 6) ----

export const PairRequest = z.object({
  host: HostInfo,
  code: z.string().regex(/^\d{6}$/),
  // 32 random bytes, base64url; only the daemon knows it.
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type PairRequest = z.infer<typeof PairRequest>;

export const PairResponse = z.object({ pairingId: z.string().min(1) });
export type PairResponse = z.infer<typeof PairResponse>;

export const PairStatus = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("approved"), token: z.string().min(1), hubUrl: z.url() }),
  z.object({ status: z.literal("rejected") }),
  z.object({ status: z.literal("expired") }),
]);
export type PairStatus = z.infer<typeof PairStatus>;
