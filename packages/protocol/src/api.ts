// Hub API contract (v1): every request and response body served under /api (except the daemon
// ingest routes, which use daemon.ts). Shared by the hub (validation + serialisation) and the web.
import { z } from "zod";
import {
  AgentConfigFile,
  AgentConfigSample,
  AgentTimeline,
  LlmTrace,
  AgentJob,
  AgentLane,
  AgentQueueSample,
  ContainersSample,
  ExecutorCatalogSample,
  ExecutorJob,
  GuestUpdates,
  HostInfo,
  LlmThread,
  LlmThreadsSample,
  OsUpdatesCheck,
  Project,
  ProjectsSample,
  Skill,
  SkillsSample,
  SystemDisk,
  SystemSample,
  TailscaleSample,
  TerminalSample,
} from "./daemon.ts";

const iso = z.iso.datetime({ offset: true });
const num = z.number();
const int = z.number().int();

// ---------- shared ----------

export const Severity = z.enum(["critical", "warn", "info"]);
export type Severity = z.infer<typeof Severity>;

export const ApiError = z.object({
  statusCode: int,
  error: z.string(),
  message: z.string(),
  issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});

export const IdParam = z.object({
  id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._:-]+$/),
});
export const PlanIdParam = z.object({ planId: z.string().uuid() });
export const JobIdParam = z.object({ id: z.string().uuid() });
export const IntegrationIdParam = z.object({
  id: z.enum(["daemons", "proxmox", "opnsense", "forges", "k3s", "tailscale", "printer", "printer3d"]),
});
export const ActionIdParam = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9.-]+$/)
    .max(64),
});

// ---------- auth ----------

export const Me = z.object({ email: z.string(), devAuth: z.boolean() });

// ---------- hosts ----------

export const HostRole = HostInfo.shape.roles.element;

export const HostSummary = z.object({
  id: z.string(),
  name: z.string(),
  roles: z.array(HostRole),
  executor: z.boolean(),
  createdAt: iso,
  lastSeenAt: iso.nullable(),
  online: z.boolean(),
  info: HostInfo.nullable(),
  cpuPercent: num.nullable(),
  memUsedBytes: int.nullable(),
  memTotalBytes: int.nullable(),
  diskMaxPercent: num.nullable(),
  // Mount point of that fullest disk.
  diskMaxMount: z.string().nullable(),
  // Busiest GPU, and the fullest GPU memory where the platform reports a total; null without a readable GPU.
  gpuPercent: num.nullable(),
  gpuMemPercent: num.nullable(),
  // Highest value in the last 24 hours, from stored metrics. Filled for the host list and host detail only (the
  // query scans a day of samples); null there when none were stored, and null in every other view.
  peaks: z.object({ cpu: num.nullable(), mem: num.nullable(), gpu: num.nullable() }),
  piThrottled: int.nullable(),
  // Silent, and the cluster took it out of service first: switched off on purpose.
  asleep: z.boolean(),
  daemonVersion: z.string().nullable(),
  latestDaemonVersion: z.string().nullable(),
  outdated: z.boolean(),
  // Owner pressed "update now" and the host has not reported a new version yet.
  updateRequested: z.boolean(),
});
export type HostSummary = z.infer<typeof HostSummary>;
export const HostList = z.object({ hosts: z.array(HostSummary) });

// Sections the hub has no dedicated schema for (new daemon collectors): stored and shown as a JSON tree.
export const GenericSection = z.object({ name: z.string(), data: z.json(), reportedAt: iso });
export type GenericSection = z.infer<typeof GenericSection>;

// This host's agent config files against the other workstations that report them. The newest copy is the one with the
// latest mtime; a deleted file never wins.
const rowBase = AgentConfigFile.shape;
export const AgentConfigRow = z.discriminatedUnion("status", [
  z.object({ ...rowBase, sha256: rowBase.sha256.unwrap(), status: z.literal("same") }),
  // Could not be read here: counted as neither different nor missing.
  z.object({ ...rowBase, sha256: z.null(), status: z.literal("unreadable") }),
  z.object({
    ...rowBase,
    sha256: rowBase.sha256.unwrap(),
    status: z.literal("differs"),
    newestHost: z.string(),
    newestModifiedAt: iso,
  }),
  // This host lacks the file: its own fields are null.
  z.object({
    path: rowBase.path,
    sha256: z.null(),
    size: z.null(),
    modifiedAt: z.null(),
    status: z.literal("missing"),
    newestHost: z.string(),
    newestModifiedAt: iso,
  }),
]);
export type AgentConfigRow = z.infer<typeof AgentConfigRow>;
export const AgentConfigView = z.object({
  truncated: z.boolean(),
  rows: z.array(AgentConfigRow),
  // User skills other agent-config hosts have and this one lacks.
  missingSkills: z.array(z.object({ name: z.string(), host: z.string() })),
});
export type AgentConfigView = z.infer<typeof AgentConfigView>;

export const HostDetail = z.object({
  host: HostSummary,
  genericSections: z.array(GenericSection),
  executorCatalog: ExecutorCatalogSample.nullable(),
  system: SystemSample.nullable(),
  /** Disks the owner chose to ignore; already removed from `system.disks`. */
  ignoredDisks: z.array(SystemDisk),
  projects: ProjectsSample.nullable(),
  agentQueue: AgentQueueSample.nullable(),
  llmThreads: LlmThreadsSample.nullable(),
  skills: SkillsSample.nullable(),
  agentConfig: AgentConfigSample.nullable(),
  // Null when the host reports no agent config or its section failed.
  agentConfigView: AgentConfigView.nullable(),
  terminals: TerminalSample.nullable(),
  tailscale: TailscaleSample.nullable(),
  containers: ContainersSample.nullable(),
});
export type HostDetail = z.infer<typeof HostDetail>;

export const HealthResponse = z.object({ ok: z.literal(true), version: z.string(), gitSha: z.string() });

// Phone alerts through Home Assistant (GET /api/alerts).
export const AlertsStatus = z.object({
  configured: z.boolean(),
  // Why alerts are off: the env vars still missing, or null when none are set.
  missing: z.array(z.string()),
  service: z.string().nullable(),
  minSeverity: Severity,
  lastRunAt: iso.nullable(),
  lastSentAt: iso.nullable(),
  lastError: z.string().nullable(),
  lastErrorAt: iso.nullable(),
});
export type AlertsStatus = z.infer<typeof AlertsStatus>;

export const UpdateHostRequest = z
  .object({ roles: z.array(HostRole).optional(), executor: z.boolean().optional() })
  .refine((v) => v.roles !== undefined || v.executor !== undefined, "nothing to update");

export const EnrolHostRequest = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/),
  roles: z.array(HostRole).default([]),
  executor: z.boolean().default(false),
});
export const EnrolHostResponse = z.object({
  host: HostSummary,
  // Shown once; only a SHA-256 hash is stored.
  token: z.string(),
});

// ---------- pairing + discovery ----------

export const PairingView = z.object({
  id: z.string(),
  // The six digits the daemon shows; compare before approving.
  code: z.string(),
  hostname: z.string(),
  os: z.string(),
  osVersion: z.string(),
  arch: z.string(),
  model: z.string().nullable(),
  sourceIp: z.string(),
  suggestedRoles: z.array(HostRole),
  createdAt: iso,
  expiresAt: iso,
  ageSec: int,
});
export type PairingView = z.infer<typeof PairingView>;
export const PairingList = z.object({ pairings: z.array(PairingView) });
export const ApprovePairingRequest = z.object({
  roles: z.array(HostRole).optional(),
  // Run community-scripts jobs on this host; only allowed when the roles include pve.
  executor: z.boolean().optional(),
});
export const PairingIdParam = z.object({ id: z.string().uuid() });

export const UnmonitoredItem = z.object({
  key: z.string(),
  name: z.string(),
  sources: z.array(z.enum(["tailscale", "kea", "proxmox"])),
  addresses: z.array(z.string()),
  macs: z.array(z.string()),
  os: z.string().nullable(),
  // "candidate" can run overwatchd; "device" is a DHCP-only network device (plug, proxy, IoT) that cannot.
  kind: z.enum(["candidate", "device"]),
  suggestedRoles: z.array(HostRole),
  installCommand: z.string().nullable(),
});
export const UnmonitoredList = z.object({ items: z.array(UnmonitoredItem) });
// ---------- storage ----------

/** Stable id of a volume the owner can ignore: a daemon disk or a Proxmox storage. */
export const volumeKey = {
  host: (hostId: string, mount: string) => `host:${hostId}:${mount}`,
  pve: (node: string, storage: string) => `pve:${node}:${storage}`,
};
export const IgnoreVolumeRequest = z.object({
  key: z
    .string()
    .regex(/^(host|pve):[^:]+:.+$/)
    .max(1000),
  ignored: z.boolean(),
});
export const IgnoredVolumes = z.object({ keys: z.array(z.string()) });

export const DiscoveryKeyParam = z.object({ key: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/) });

// ---------- projects ----------

export const ProjectFlag = z.enum(["dirty", "unpushed", "no-remote", "stale", "plain"]);
export type ProjectFlag = z.infer<typeof ProjectFlag>;
export const ProjectView = Project.extend({
  hostId: z.string(),
  hostName: z.string(),
  flags: z.array(ProjectFlag),
});
export type ProjectView = z.infer<typeof ProjectView>;
export const ProjectsQuery = z.object({
  filter: ProjectFlag.optional(),
  host: z.string().optional(),
});
export const ProjectActivityQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(90) });
export const ProjectActivity = z.object({
  days: int,
  from: z.iso.date(),
  to: z.iso.date(),
  // Commits per day across all projects (zero days omitted).
  totals: z.array(z.object({ date: z.iso.date(), count: int })),
  projects: z.array(
    z.object({
      hostId: z.string(),
      hostName: z.string(),
      path: z.string(),
      name: z.string(),
      total: int,
      byDay: z.array(z.object({ date: z.iso.date(), count: int })),
    }),
  ),
});
// Machines whose daemon tried to read this and failed: their part of the list is missing.
const Unread = z.array(z.object({ hostId: z.string(), hostName: z.string(), error: z.string() })).default([]);
export const ProjectList = z.object({ projects: z.array(ProjectView), total: int, unread: Unread });

// ---------- threads, skills, queue ----------

export const ThreadView = LlmThread.extend({ hostId: z.string(), hostName: z.string() });
export const ThreadList = z.object({
  threads: z.array(ThreadView),
  counts: z.array(z.object({ hostId: z.string(), source: LlmThread.shape.source, total: int, active24h: int })),
  // Per host running T3 Code: when its threads were working over the last week.
  timelines: z.array(AgentTimeline.extend({ hostId: z.string(), hostName: z.string(), error: z.string().nullable() })),
  unread: Unread,
});

export const SkillView = Skill.extend({ hostId: z.string(), hostName: z.string() });
export const SkillList = z.object({
  skills: z.array(SkillView),
  // Same skill name found in more than one distinct realPath.
  duplicates: z.array(z.object({ name: z.string(), paths: z.array(z.string()) })),
  // Invocations per host and skill as the daemon names it (`pr`, `plugin:skill`, or any slash command).
  usage: z.array(z.object({ hostId: z.string(), skill: z.string(), last30d: int, lastUsed: z.iso.date().nullable() })),
});

export const QueueJobView = AgentJob.extend({
  hostId: z.string(),
  hostName: z.string(),
});
export const QueueLaneView = AgentLane.extend({
  hostId: z.string(),
  hostName: z.string(),
  // From the host's agentQueue section: whether its agent-heavy can reorder (absent: its daemon does not say).
  canMove: z.boolean().optional(),
});
export const QueueList = z.object({ jobs: z.array(QueueJobView), lanes: z.array(QueueLaneView), unread: Unread });

// ---------- integrations ----------

export const IntegrationState = z.enum(["ok", "error", "not-configured"]);
export const IntegrationStatus = z.object({
  id: IntegrationIdParam.shape.id,
  name: z.string(),
  status: IntegrationState,
  pollIntervalSec: int,
  lastPollAt: iso.nullable(),
  lastError: z.string().nullable(),
  // Why the module is not configured (names of missing env vars, never values).
  reason: z.string().nullable(),
});
export type IntegrationStatus = z.infer<typeof IntegrationStatus>;
export const IntegrationList = z.object({ integrations: z.array(IntegrationStatus) });

// A guest whose newest successful backup is older than this needs attention.
export const BACKUP_STALE_DAYS = 7;

/** Guests never backed up first, then the oldest backup first. */
export const backupsWorstFirst = <T extends { lastOkAt: string | null }>(guests: T[]): T[] =>
  guests.toSorted((a, b) => (a.lastOkAt ?? "").localeCompare(b.lastOkAt ?? ""));

export const ProxmoxSnapshot = z.object({
  nodes: z.array(
    z.object({ node: z.string(), status: z.string(), cpu: num, maxcpu: int, mem: num, maxmem: num, uptime: int }),
  ),
  guests: z.array(
    z.object({
      vmid: int,
      type: z.enum(["qemu", "lxc"]),
      name: z.string(),
      node: z.string(),
      status: z.string(),
      template: z.boolean(),
      cpu: num,
      maxcpu: num,
      mem: num,
      maxmem: num,
      disk: num,
      maxdisk: num,
      netin: num,
      netout: num,
      uptime: int,
      tags: z.array(z.string()),
      // LXC only, and only when the guest's config could be read.
      config: z
        .object({
          unprivileged: z.boolean(),
          onboot: z.boolean(),
          bridge: z.string().nullable(),
          vlan: int.nullable(),
          mac: z.string().nullable(),
          ip: z.string().nullable(),
        })
        .optional(),
    }),
  ),
  storage: z.array(z.object({ storage: z.string(), node: z.string(), status: z.string(), used: num, total: num })),
  tasks: z.array(
    z.object({
      upid: z.string(),
      node: z.string(),
      type: z.string(),
      user: z.string(),
      status: z.string().nullable(),
      startedAt: iso,
      endedAt: iso.nullable(),
    }),
  ),
  nextId: int.nullable(),
  // vzdump jobs and each guest's newest backup, read from the task history (the read-only token cannot list backup
  // files). Optional: snapshots stored before this field existed still parse.
  backups: z
    .object({
      jobs: z.array(
        z.object({
          id: z.string(),
          enabled: z.boolean(),
          schedule: z.string().nullable(),
          storage: z.string().nullable(),
          nextRunAt: iso.nullable(),
          vmids: z.array(int),
          // Picks its guests itself ("all" or a pool), so nothing can be added to a list.
          ownPick: z.boolean().default(false),
          // Runs for guests on this node only.
          node: z.string().nullable().default(null),
        }),
      ),
      guests: z.array(
        z.object({
          vmid: int,
          // Newest successful backup in the task history, null when none, and the storage it went to when the log
          // names one (a guest's own backup to the default storage does not).
          lastOkAt: iso.nullable(),
          lastOkStorage: z.string().nullable(),
          // The newest attempt, successful or not.
          lastAttempt: z.object({ at: iso, ok: z.boolean() }).nullable(),
          // The best job covering the guest: an enabled one, else a disabled one, else none; unknown when a job's guest
          // list could not be read and no enabled job covers it.
          job: z.enum(["enabled", "disabled", "none", "unknown"]),
          // False when part of the cluster's backup history could not be read (an offline node, a task list or a
          // log): the backup fields above may then be missing or older than the truth.
          known: z.boolean(),
        }),
      ),
      // Start of the oldest vzdump task Proxmox still keeps; older backups are not visible.
      historySince: iso.nullable(),
      // Newest finished backup run per node (a job run when the node has one, else a single-guest backup).
      lastRuns: z.array(
        z.object({ node: z.string(), upid: z.string(), ok: z.boolean(), status: z.string(), endedAt: iso }),
      ),
      // Parts that could not be read (a node's task list, a job's guests, task logs); the rest is still shown.
      errors: z.array(z.string()),
    })
    .optional(),
  // Set when the backup status could not be read at all; `backups` is then absent.
  backupsError: z.string().optional(),
});

const CaddyRecord = z.object({ uuid: z.string(), name: z.string(), detail: z.string() });
export const CaddyRoute = z.object({
  uuid: z.string(), // the handler
  subdomain: z.string().nullable(), // null: it hangs on a base domain
  fqdn: z.string(),
  hosts: z.array(z.string()),
  port: z.string().nullable(),
  // The handler's own switch, that of the names above it, and both together.
  on: z.boolean(),
  siteOn: z.boolean(),
  live: z.boolean(),
});
export type CaddyRoute = z.infer<typeof CaddyRoute>;

export const OpnsenseSnapshot = z.object({
  system: z.object({ name: z.string().nullable(), version: z.string().nullable() }),
  firmware: z.object({
    status: z.string(),
    message: z.string().nullable(),
    updatesAvailable: z.boolean(),
    needsReboot: z.boolean(),
  }),
  gateways: z.array(
    z.object({
      name: z.string(),
      address: z.string().nullable(),
      status: z.string(),
      delayMs: num.nullable(),
      lossPercent: num.nullable(),
    }),
  ),
  interfaces: z.array(
    z.object({
      // The name given to it on the firewall, else the device.
      name: z.string(),
      device: z.string(),
      // The firewall's own addresses on it ("10.100.50.1/24"). Without one it carries no network of its own.
      addresses: z.array(z.string()).default([]),
      // Everything that passed since the firewall started.
      rxBytes: num,
      txBytes: num,
    }),
  ),
  keaLeases: z.array(
    z.object({ ip: z.string(), mac: z.string(), hostname: z.string().nullable(), state: z.string().nullable() }),
  ),
  keaReservations: z.array(
    z.object({
      uuid: z.string(),
      ip: z.string(),
      mac: z.string(),
      hostname: z.string().nullable(),
      description: z.string().nullable(),
    }),
  ),
  unboundOverrides: z.array(
    z.object({
      uuid: z.string(),
      hostname: z.string(),
      domain: z.string(),
      ip: z.string(),
      description: z.string().nullable(),
    }),
  ),
  caddy: z.object({
    domains: z.array(CaddyRecord),
    subdomains: z.array(CaddyRecord),
    handles: z.array(CaddyRecord),
    accessLists: z.array(CaddyRecord),
    // Every enabled site with where it goes and what keeps strangers out. Absent = Caddy could not be read (needs the
    // "Services: Caddy" privilege), which is not the same as no sites.
    sites: z
      .array(
        z.object({
          fqdn: z.string(),
          upstreams: z.array(z.object({ host: z.string(), port: z.string().nullable() })),
          // Access list name, "login" for forward auth, basic auth or client certificates; null = open to anyone.
          gate: z.string().nullable(),
        }),
      )
      .optional(),
    // Every handler, switched off ones included, with the ids to change it. Absent for the same reason as `sites`.
    routes: z.array(CaddyRoute).optional(),
    // Subdomains without any handler: a name that is still in Caddy with nothing configured behind it.
    unrouted: z.array(z.object({ uuid: z.string(), fqdn: z.string() })).optional(),
  }),
  // Devices the firewall has seen recently. Optional: needs the "Diagnostics: ARP Table" privilege.
  arp: z.array(z.object({ ip: z.string(), mac: z.string(), vendor: z.string().nullable() })).optional(),
  services: z.array(z.object({ name: z.string(), description: z.string().nullable(), running: z.boolean() })),
});

export const CiStatus = z.enum(["success", "failure", "running", "queued", "cancelled", "unknown"]);
export const ForgesSnapshot = z.object({
  forges: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(["forgejo", "github"]),
      url: z.string(),
      error: z.string().nullable(),
      repos: z.array(
        z.object({
          fullName: z.string(),
          defaultBranch: z.string(),
          openPrs: int,
          openIssues: int,
          htmlUrl: z.string(),
          defaultBranchCi: CiStatus,
          // False: CI and pull requests were not read, because it is not among the most recently active or the read failed.
          detailsRead: z.boolean().optional(),
        }),
      ),
      // Open pull requests of the most recently active repos (title/author for the activity feed).
      prs: z
        .array(
          z.object({
            repo: z.string(),
            number: int,
            title: z.string(),
            author: z.string(),
            updatedAt: iso,
            htmlUrl: z.string().nullable(),
          }),
        )
        .default([]),
      runs: z.array(
        z.object({
          repo: z.string(),
          id: z.string(),
          status: CiStatus,
          branch: z.string().nullable(),
          // Set only on runs waiting for a runner: when the forge queued them (null: unknown). Runs waiting on a
          // person or a rule (approval, environment, concurrency) leave it unset, as do snapshots stored before it existed.
          queuedAt: iso.nullable().optional(),
          startedAt: iso.nullable(),
          durationSec: num.nullable(),
          htmlUrl: z.string().nullable(),
        }),
      ),
    }),
  ),
});

/** Queued and waiting for a runner, not for approval: the runs the queue-health alert and KPI count. */
export const waitsForRunner = (r: { status: string; queuedAt?: string | null }): boolean =>
  r.status === "queued" && r.queuedAt !== undefined;

/** v1.37.3+k3s1 -> [1, 37, 3, 1]; null for anything else. */
export function k3sParts(v: string): number[] | null {
  const m = /^v(\d+)\.(\d+)\.(\d+)\+k3s(\d+)$/.exec(v);
  return m ? m.slice(1).map(Number) : null;
}
export function compareK3s(a: string, b: string): number {
  const x = k3sParts(a) ?? [];
  const y = k3sParts(b) ?? [];
  for (let i = 0; i < 4; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export const LabelSelector = z.object({
  matchLabels: z.record(z.string(), z.string()).default({}),
  matchExpressions: z
    .array(z.object({ key: z.string(), operator: z.string(), values: z.array(z.string()).default([]) }))
    .default([]),
});

export const K3sSnapshot = z.object({
  nodes: z.array(
    z.object({
      name: z.string(),
      ready: z.boolean(),
      kubeletVersion: z.string(),
      cpuAllocatable: num,
      memAllocatableBytes: num,
      cpuUsage: num.nullable(),
      memUsageBytes: num.nullable(),
      podCount: int,
      labels: z.record(z.string(), z.string()),
      // node-role.kubernetes.io/control-plane label present.
      controlPlane: z.boolean().default(false),
      // Taken out of service (cordoned). Not ready as well: switched off on purpose, for example by the Pi scale-down.
      cordoned: z.boolean().default(false),
      osImage: z.string().default(""),
      kernelVersion: z.string().default(""),
    }),
  ),
  // Every pod (a homelab cluster is small): the Cluster page lists them per node and opens their logs.
  pods: z
    .array(
      z.object({
        namespace: z.string(),
        name: z.string(),
        node: z.string().nullable(),
        phase: z.string(),
        ready: int,
        containers: z.array(z.string()),
        restarts: int,
        startedAt: iso.nullable(),
      }),
    )
    .default([]),
  // system-upgrade-controller Plans (null: not installed or not readable).
  upgradePlans: z
    .array(
      z.object({
        name: z.string(),
        version: z.string().nullable(),
        // Nodes the controller is upgrading right now.
        applying: z.array(z.string()),
        // The Plan's node selector (Kubernetes LabelSelector); the page evaluates it against node labels.
        selector: LabelSelector,
      }),
    )
    .nullable()
    .default(null),
  // Latest k3s on the stable channel (update.k3s.io), null when unreachable.
  latestK3s: z.string().nullable().default(null),
  notReadyPods: z.array(
    z.object({
      namespace: z.string(),
      name: z.string(),
      // Owning Deployment, CronJob or other controller; absent in snapshots from before it was collected.
      workload: z.string().nullable().default(null),
      node: z.string().nullable(),
      phase: z.string(),
      reason: z.string().nullable(),
      restarts: int,
    }),
  ),
  warningEvents: z.array(
    z.object({
      namespace: z.string(),
      object: z.string(),
      reason: z.string(),
      message: z.string(),
      count: int,
      lastSeen: iso.nullable(),
    }),
  ),
  totalRestarts: int,
  metricsServer: z.boolean(),
});

// Pod logs (GET /api/cluster/logs): the last `tail` lines of one container, fetched on demand.
const DnsLabel = z.string().regex(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/);
export const PodLogsQuery = z.object({
  namespace: DnsLabel,
  pod: z.string().regex(/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/),
  container: DnsLabel.optional(),
  tail: z.coerce.number().int().min(10).max(2000).default(300),
  // The previous instance's logs: why a crash-looping container died.
  previous: z.enum(["true", "false"]).default("false"),
});
export const PodLogs = z.object({ text: z.string(), truncated: z.boolean() });

export const TailscaleDevice = z.object({
  id: z.string(),
  name: z.string(),
  hostname: z.string(),
  os: z.string(),
  addresses: z.array(z.string()),
  online: z.boolean(),
  lastSeen: iso.nullable(),
  authorized: z.boolean(),
  keyExpiry: iso.nullable(),
  keyExpiryDisabled: z.boolean(),
  updateAvailable: z.boolean(),
  tags: z.array(z.string()),
});
export const TailscaleSnapshot = z.object({ devices: z.array(TailscaleDevice) });

export const DaemonsSnapshot = z.object({
  hosts: z.array(z.object({ id: z.string(), name: z.string(), online: z.boolean(), lastSeenAt: iso.nullable() })),
});

// Printer status read straight from the printer (IPP on :631, HP LEDM on :80); see integrations/printer.
export const PrinterMarker = z.object({
  name: z.string(),
  colors: z.array(z.string()), // "#RRGGBB"; several for a tri-colour cartridge
  level: int.nullable(), // percent; null = the printer does not know (e.g. refilled cartridge)
  low: int.nullable(),
  high: int.nullable(),
  cartridge: z.string().nullable(), // reorder number, e.g. "303XL"
  state: z.string().nullable(), // LEDM consumable state, e.g. "used", "refilledBlack"
  refilled: z.boolean().nullable(),
});
export const PrinterTray = z.object({
  name: z.string(), // "Main tray", "Photo tray"
  widthMm: num.nullable(),
  heightMm: num.nullable(),
  mediaType: z.string().nullable(),
  status: z.enum(["ok", "empty", "unknown"]),
});
export const PrinterAlert = z.object({
  source: z.enum(["ipp", "ledm"]),
  id: z.string().nullable(),
  text: z.string(),
  severity: z.enum(["info", "warning", "error"]),
});
export const PrinterStateReason = z.object({
  keyword: z.string(), // "media-empty"
  severity: z.enum(["report", "warning", "error"]),
  text: z.string(),
});
export const PrinterCounters = z.object({
  total: int,
  color: int,
  mono: int,
  simplexSheets: int,
  duplexSheets: int,
  jams: int,
  mispicks: int,
  scans: int,
  flatbedScans: int,
  adfScans: int,
});
export const PrinterInfo = z.object({
  model: z.string().nullable(),
  firmware: z.string().nullable(),
  state: z.enum(["idle", "processing", "stopped"]),
  stateReasons: z.array(PrinterStateReason),
  powerSave: z.boolean(),
  alerts: z.array(PrinterAlert),
  markers: z.array(PrinterMarker),
  trays: z.array(PrinterTray),
  mediaReady: z.array(z.string()),
  ppm: z.object({ mono: int.nullable(), color: int.nullable() }),
  uptimeSec: int.nullable(),
  counters: PrinterCounters.nullable(),
  ewsUrl: z.string().nullable(),
  supplyUrl: z.string().nullable(),
  lastSeen: iso,
});

// A Prusa 3D printer over PrusaLink. `state` is PrusaLink's own word, lower-cased (idle, busy, printing, paused,
// finished, stopped, error, attention, ready); unknown future states pass through.
export const Printer3dJob = z.object({
  id: int,
  name: z.string(),
  // The job's own state, lower-cased (it can say finished while the printer already says idle).
  state: z.string().nullable(),
  progress: num,
  timePrintingSec: int,
  timeRemainingSec: int.nullable(),
  // PrusaLink path of the file's preview image; fetched through GET /api/printer3d/thumbnail.
  thumbnail: z.string().nullable(),
});
export const Printer3dSnapshot = z.object({
  state: z.string(),
  job: Printer3dJob.nullable(),
  temps: z.object({
    nozzle: num.nullable(),
    nozzleTarget: num.nullable(),
    bed: num.nullable(),
    bedTarget: num.nullable(),
  }),
  // When the current pause began (tracked across polls), so a long pause can be flagged.
  pausedSince: iso.nullable(),
  // Jobs seen to end, newest first (kept across polls; PrusaLink has no job history of its own).
  history: z.array(
    z.object({
      id: int,
      name: z.string(),
      result: z.enum(["finished", "stopped", "error"]),
      endedAt: iso,
      durationSec: int,
    }),
  ),
  lastSeen: iso,
});

export const IntegrationSnapshot = z.discriminatedUnion("id", [
  z.object({ id: z.literal("daemons"), data: DaemonsSnapshot }),
  z.object({ id: z.literal("proxmox"), data: ProxmoxSnapshot }),
  z.object({ id: z.literal("opnsense"), data: OpnsenseSnapshot }),
  z.object({ id: z.literal("forges"), data: ForgesSnapshot }),
  z.object({ id: z.literal("k3s"), data: K3sSnapshot }),
  z.object({ id: z.literal("tailscale"), data: TailscaleSnapshot }),
  z.object({ id: z.literal("printer"), data: PrinterInfo }),
  z.object({ id: z.literal("printer3d"), data: Printer3dSnapshot }),
]);
export type IntegrationSnapshot = z.infer<typeof IntegrationSnapshot>;
export const IntegrationDetail = z.object({
  status: IntegrationStatus,
  snapshot: IntegrationSnapshot.nullable(),
});

// ---------- attention + overview ----------

export const AttentionItem = z.object({
  id: z.string(),
  // Items sharing a group are one thing for phone alerts (e.g. the pods of one workload, whose names change).
  group: z.string().optional(),
  // What a summarizing item stands for: each part alerts on its own, so a new one is not hidden by those already known.
  parts: z.array(z.object({ id: z.string(), severity: Severity, title: z.string(), detail: z.string() })).optional(),
  severity: Severity,
  kind: z.string(),
  title: z.string(),
  detail: z.string(),
  // The daemon host the item concerns, and for project items the folder on it (absolute, as the daemon reports it).
  host: z.object({ id: z.string(), name: z.string() }).optional(),
  path: z.string().optional(),
  // Ids of the machines it is also about, when it stands for several or comes from an integration: their pages show it.
  hosts: z.array(z.string()).optional(),
  // In-app link to the source (web route), e.g. /hosts/<id>.
  source: z.object({
    type: z.enum(["host", "project", "integration", "thread", "job", "guest", "repo"]),
    id: z.string(),
    href: z.string(),
  }),
});
export type AttentionItem = z.infer<typeof AttentionItem>;

export const Overview = z.object({
  generatedAt: iso,
  attention: z.array(AttentionItem),
  summary: z.object({
    hostsTotal: int,
    hostsOnline: int,
    hostsAsleep: int,
    // Over machines and Proxmox storage, like the Storage page.
    fullestDisk: z.object({ name: z.string(), percent: num }).nullable(),
    projectsTotal: int,
    projectsDirty: int,
    guestsRunning: int,
    guestsTotal: int,
    podsNotReady: int,
    openPrs: int,
    failingCi: int,
    queueRunning: int,
    queueWaiting: int,
  }),
  integrations: z.array(IntegrationStatus),
  dryRun: z.boolean(),
});
export type Overview = z.infer<typeof Overview>;

// ---------- homelab management ----------

export const MacAddress = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/, "Use a MAC address like 2c:f0:5d:11:22:33");

// Where a new container can go: one Proxmox node with its VLAN and bridge.
export const LaneView = z.object({
  node: z.string(),
  vlan: int,
  bridge: z.string(),
  subnet: z.string(),
  // What the next container there would get, from the last poll. The plan decides again from live data.
  next: z.object({ ctid: int, ip: z.string(), mac: z.string(), reclaims: z.string().nullable() }).nullable(),
  apps: z.array(z.string()),
  // Why nothing can be launched there now; null = ready.
  unavailable: z.string().nullable(),
});
export type LaneView = z.infer<typeof LaneView>;

export const GuestUpdateView = GuestUpdates.extend({
  node: z.string(),
  name: z.string(),
  checkedAt: iso,
  latest: z.object({ version: z.string(), url: z.string() }).nullable(),
  appUpdate: z.boolean(),
});
export type GuestUpdateView = z.infer<typeof GuestUpdateView>;

// ---------- package updates of the Raspberry Pis ----------

export const PiUpdate = z.object({
  hostId: z.string(),
  name: z.string(),
  online: z.boolean(),
  // Switched off on purpose, see HostSummary.asleep.
  asleep: z.boolean(),
  // It runs the cluster, so it goes last.
  controlPlane: z.boolean(),
  // Why it cannot be updated from here now, and whether a newer daemon solves that.
  blocked: z.object({ reason: z.string(), oldDaemon: z.boolean() }).nullable(),
  // Null: this machine has not looked yet. `error` when it tried and could not.
  check: OsUpdatesCheck.nullable(),
  // The newest update asked for. `waiting`: its turn has not come, or the machine is off.
  job: z
    .object({
      state: z.enum(["waiting", "running", "succeeded", "failed"]),
      // When it was asked for, started or ended.
      at: iso,
      log: z.string(),
    })
    .nullable(),
});
export type PiUpdate = z.infer<typeof PiUpdate>;

// Packages that the Pis do not all have in the same version. One that only some of them have is not a difference.
export const PackageDrift = z.object({
  // The Pis that were compared, and on how many packages another one has a newer version.
  compared: z.array(z.object({ name: z.string(), behind: int })),
  // No package list, or one from before its last update.
  notCompared: z.array(z.string()),
  // Packages that at least two of them have.
  shared: int,
  // Newest version first.
  packages: z.array(
    z.object({ name: z.string(), versions: z.array(z.object({ version: z.string(), on: z.array(z.string()) })) }),
  ),
});
export type PackageDrift = z.infer<typeof PackageDrift>;
export const PiUpdateList = z.object({ pis: z.array(PiUpdate), drift: PackageDrift });

export const FindingKind = z.enum(["open", "dead-route", "privileged", "identity", "autostart", "service", "host"]);
export type FindingKind = z.infer<typeof FindingKind>;
export const Finding = z.object({
  // Names the situation, not only the container or site: a changed situation is a new finding, so an old "intended" does
  // not cover it.
  key: z.string(),
  kind: FindingKind,
  // The container, site or service it is about.
  subject: z.string(),
  vmid: int.nullable(),
  // The machine it was found on, and the check: the same problem on ten machines is listed under one heading.
  host: z.object({ id: z.string(), check: z.string() }).optional(),
  severity: Severity,
  title: z.string(),
  detail: z.string(),
  // The owner looked at it and it is meant to be this way: listed, but no longer in Attention.
  acknowledged: z.boolean(),
});
export type Finding = z.infer<typeof Finding>;
export const AcknowledgeRequest = z.object({ key: z.string().min(1).max(2000), acknowledged: z.boolean() });

export const WakeDeviceInput = z.object({ name: z.string().trim().min(1).max(60), mac: MacAddress, ip: z.ipv4() });
export const WakeDevice = z.object({
  id: z.string(),
  ...WakeDeviceInput.shape,
  // Name of the online host that would send the packet; null = no host on that network.
  relay: z.string().nullable(),
});
export type WakeDevice = z.infer<typeof WakeDevice>;
export const WakeDeviceIdParam = z.object({ id: z.uuid() });

// ---------- alignment: containers, DHCP reservations and Caddy routes side by side ----------

const recordId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/); // ends up in a request path
const guestId = z.number().int().min(100).max(999_999_999);
export const AlignFix = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("add-reservation"), vmid: guestId }),
  z.object({ kind: z.literal("rename-reservation"), uuid: recordId }),
  z.object({ kind: z.literal("delete-reservation"), uuid: recordId }),
  z.object({ kind: z.literal("set-network"), vmid: guestId }),
  z.object({ kind: z.literal("route-off"), uuid: recordId }),
  z.object({ kind: z.literal("route-on"), uuid: recordId }),
  z.object({ kind: z.literal("delete-route"), uuid: recordId }),
  z.object({ kind: z.literal("delete-hostname"), uuid: recordId }),
  // Applies what is already saved on the firewall, after an earlier run saved a change but could not apply it.
  z.object({ kind: z.literal("apply"), service: z.enum(["kea", "caddy"]) }),
]);
export type AlignFix = z.infer<typeof AlignFix>;
export const alignFixKey = (f: AlignFix): string =>
  [f.kind, "uuid" in f ? f.uuid : "vmid" in f ? f.vmid : f.service].join(":");

export const AlignProblem = z.object({
  title: z.string(),
  detail: z.string(),
  // null: Overwatch can only point it out.
  fix: AlignFix.nullable(),
  // What the fix does besides correcting a record; only "none" is selected beforehand.
  effect: z.enum(["none", "restart", "delete"]),
});
export type AlignProblem = z.infer<typeof AlignProblem>;

export const AlignGuest = z.object({
  vmid: int,
  name: z.string(),
  node: z.string(),
  status: z.string(),
  mac: z.string().nullable(),
  ip: z.string().nullable(),
  routes: z.array(
    CaddyRoute.extend({
      // Overwatch switched it off because the container stopped, and switches it on again when it runs.
      held: z.boolean(),
      // Overwatch's own address or its login: never switched off.
      own: z.boolean(),
    }),
  ),
  problems: z.array(AlignProblem),
});
export type AlignGuest = z.infer<typeof AlignGuest>;

export const AlignmentView = z.object({
  guests: z.array(AlignGuest),
  // Records without a container.
  leftovers: z.array(
    z.object({ what: z.enum(["route", "hostname", "reservation"]), name: z.string(), problem: AlignProblem }),
  ),
  notChecked: z.array(z.string()),
  // Changes that were saved on the firewall by a plan that could not apply them.
  unapplied: z.array(z.object({ service: z.enum(["kea", "caddy"]), planId: z.string(), title: z.string() })),
  // Whether routes follow their container (off in dry-run).
  following: z.boolean(),
});
export type AlignmentView = z.infer<typeof AlignmentView>;

export const HomelabView = z.object({
  lanes: z.array(LaneView),
  updates: z.object({
    guests: z.array(GuestUpdateView),
    // Nodes whose containers are not checked, and why.
    // `oldDaemon`: the machine whose daemon is too old for it.
    unchecked: z.array(
      z.object({ node: z.string(), guests: int, reason: z.string(), oldDaemon: z.string().optional() }),
    ),
  }),
  findings: z.array(Finding),
  // What the machines' security checks could not look at.
  securityUnchecked: z.array(z.string()),
  devices: z.array(WakeDevice),
  suggestions: z.array(z.object({ name: z.string(), ip: z.string(), mac: z.string(), vendor: z.string().nullable() })),
  alignment: AlignmentView,
});
export type HomelabView = z.infer<typeof HomelabView>;

// ---------- metrics ----------

export const MetricsQuery = z.object({
  series: z.string().regex(/^[a-z0-9._-]+$/),
  host: z.string().optional(), // scope: host id, or e.g. a vmid / repo / interface for integration series
  from: iso.optional(),
  to: iso.optional(),
});
export const MetricPoint = z.object({ t: iso, v: num, min: num.optional(), max: num.optional() });
export const MetricSeries = z.object({
  series: z.string(),
  scope: z.string().nullable(),
  resolution: z.enum(["raw", "5m", "mixed"]),
  points: z.array(MetricPoint),
});
export const MetricCatalog = z.object({
  series: z.array(z.object({ series: z.string(), scopes: z.array(z.string()) })),
});

// ---------- actions, plans, execution ----------

export const HttpTarget = z.enum(["proxmox", "opnsense", "tailscale", "k8s", "gitops"]);
export const PlannedHttpRequest = z.object({
  kind: z.literal("http"),
  target: HttpTarget,
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string(),
  query: z.record(z.string(), z.string()).default({}),
  // String values "$ref:<stepId>.<field>" are replaced by that field of the earlier step's response.
  body: z.json().optional(),
  contentType: z.enum(["json", "merge-patch"]).default("json"),
  // The body field is a comma list others may change while the plan runs: right before sending, the current list is read
  // from the same path and only these values are added to it. The body shows the list as it was when planning.
  addToList: z.object({ field: z.string(), values: z.array(z.string()) }).optional(),
});
// Last step of a launch: resolve the hostname and GET it over normal TLS; success is any non-5xx response.
export const PlannedVerify = z.object({
  kind: z.literal("verify"),
  url: z.string().startsWith("https://"),
  attempts: int.min(1).max(30).default(12),
  intervalSec: int.min(1).max(60).default(10),
});
export const PlannedExecutorJob = z.object({
  kind: z.literal("executor"),
  spec: ExecutorJob.shape.spec,
  // The host that must run the job. Optional only so stored plans from before every job named one still parse.
  hostId: z.string().optional(),
  // The machine is off: leave the job for when it is next on, and do not wait for it.
  whenOn: z.boolean().optional(),
});
export const PlanStep = z.object({
  id: z.string(),
  description: z.string(),
  request: z.discriminatedUnion("kind", [PlannedHttpRequest, PlannedExecutorJob, PlannedVerify]),
  // Read-only evidence gathered while planning (e.g. the Kubernetes server-side dry-run response).
  preview: z.json().optional(),
});
export type PlanStep = z.infer<typeof PlanStep>;

export const StepResult = z.object({
  stepId: z.string(),
  status: z.enum(["ok", "failed", "skipped", "would-send"]),
  response: z.json().optional(),
  error: z.string().optional(),
  startedAt: iso.nullable(),
  finishedAt: iso.nullable(),
});
export type StepResult = z.infer<typeof StepResult>;

export const ReclaimInfo = z.object({
  ctid: int,
  ip: z.string(),
  oldHostname: z.string(),
  records: z.array(
    z.object({
      kind: z.enum(["kea-reservation", "unbound-override", "caddy-subdomain", "caddy-handle"]),
      uuid: z.string(),
      label: z.string(),
    }),
  ),
  // Must be typed verbatim in `reclaimConfirmation` when executing.
  confirm: z.string(),
});

export const ExecutionResult = z.object({
  planId: z.string(),
  dryRun: z.boolean(),
  status: z.enum(["running", "succeeded", "failed", "dry-run"]),
  steps: z.array(StepResult),
  startedAt: iso,
  finishedAt: iso.nullable(),
});
export type ExecutionResult = z.infer<typeof ExecutionResult>;

export const Plan = z.object({
  id: z.string().uuid(),
  actionId: z.string(),
  title: z.string(),
  createdAt: iso,
  expiresAt: iso,
  input: z.json(),
  // The exact text that must be typed to execute.
  confirm: z.string(),
  reclaim: ReclaimInfo.nullable(),
  warnings: z.array(z.string()),
  steps: z.array(PlanStep),
  // dry-run-complete: the plan was dry-run executed; make a new plan to run it for real.
  status: z.enum(["planned", "executing", "succeeded", "failed", "expired", "dry-run-complete"]),
  execution: ExecutionResult.nullable(),
  // While it executes: the steps in hand (container updates run side by side). Only on a single plan, not in lists.
  live: z
    .array(
      z.object({
        stepId: z.string(),
        // waiting: another plan goes first, or its machine is full. starting: the machine has not taken the job yet.
        state: z.enum(["waiting", "starting", "running"]),
        since: iso,
        // Title of the plan that goes first; null when there is none.
        waitsFor: z.string().nullable(),
        log: z.string(),
      }),
    )
    .optional(),
});
export type Plan = z.infer<typeof Plan>;

export const ActionDefinitionView = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  integration: IntegrationIdParam.shape.id,
  inputSchema: z.json(), // JSON Schema of the action input
  available: z.boolean(),
  unavailableReason: z.string().nullable(),
});
export const ActionList = z.object({ actions: z.array(ActionDefinitionView), dryRun: z.boolean() });

export const PlanRequest = z.object({ input: z.json() });
export const ExecuteRequest = z.object({ confirmation: z.string(), reclaimConfirmation: z.string().optional() });

export const AuditEntry = z.object({
  id: int,
  at: iso,
  actor: z.string(),
  kind: z.enum(["plan", "execute", "enrol", "update", "pair", "dismiss", "print", "scan", "alerts"]),
  planId: z.string().nullable(),
  dryRun: z.boolean().nullable(),
  summary: z.string(),
  payload: z.json(),
});
export const AuditList = z.object({ entries: z.array(AuditEntry) });
export const AuditQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) });

// ---------- catalog (community-scripts) ----------

export const CommunityScriptApp = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  type: z.string(),
  port: int.nullable(),
});
export const CatalogList = z.object({ apps: z.array(CommunityScriptApp) });

// ---------- usage (tokens + estimated cost) ----------

export const UsageRange = z.enum(["today", "7d", "30d", "90d", "6m"]);
export const UsageGroupBy = z.enum(["host", "model", "project", "source"]);
export const UsageMetric = z.enum(["tokens", "cost"]);
export const UsageQuery = z.object({
  range: UsageRange.default("30d"),
  groupBy: UsageGroupBy.default("model"),
  metric: UsageMetric.default("tokens"),
});

const Kpi = z.object({
  value: num,
  previous: num,
  // (value - previous) / previous * 100, i.e. a percentage (e.g. 202 = +202 %); null when the previous period had none.
  deltaPct: num.nullable(),
});
const Group = z.object({ key: z.string(), label: z.string() });
const Breakdown = z.array(
  Group.extend({
    value: num,
    // Share of the metric total (0..1).
    share: num,
    // One value per day of the range, for sparklines.
    daily: z.array(num),
  }),
);

export const UsageResponse = z.object({
  range: UsageRange,
  groupBy: UsageGroupBy,
  metric: UsageMetric,
  from: z.iso.date(),
  to: z.iso.date(),
  previousFrom: z.iso.date(),
  previousTo: z.iso.date(),
  kpis: z.object({
    // Tokens = input + output (cache traffic is reported separately in `tokenParts`).
    tokens: Kpi,
    // Estimated USD; models without a known price contribute nothing (see unknownModels).
    cost: Kpi,
    sessions: Kpi,
  }),
  tokenParts: z.object({ input: num, output: num, cacheRead: num, cacheWrite: num }),
  groups: z.array(Group),
  days: z.array(
    z.object({
      date: z.iso.date(),
      // The current, still incomplete day.
      partial: z.boolean(),
      total: num,
      values: z.array(z.object({ key: z.string(), value: num })),
    }),
  ),
  models: Breakdown,
  projects: Breakdown,
  hosts: Breakdown,
  unknownModels: z.array(z.object({ model: z.string(), source: z.string(), tokens: num })),
  pricing: z.object({ verifiedAt: z.string() }),
});
export type UsageResponse = z.infer<typeof UsageResponse>;

// ---------- recent work feed ----------

export const ActivityItem = z.object({
  kind: z.enum(["thread", "job", "pr", "ci"]),
  title: z.string(),
  subtitle: z.string(),
  // Identity line parts: agent@host, e.g. claude@mbp.
  agent: z.string(),
  host: z.string(),
  hostId: z.string().nullable(),
  at: iso,
  href: z.string().optional(),
  // A CI run or agent job that ended badly.
  failed: z.boolean().optional(),
});
export const ActivityList = z.object({ items: z.array(ActivityItem) });

// What runs now and what ended in the last day, in one line each.
export const GoingOn = z.object({
  id: z.string(),
  kind: z.enum(["thread", "job", "ci", "action"]),
  title: z.string(),
  project: z.string().nullable(),
  // The machine, or the forge a CI run is on.
  where: z.string(),
  // Start of what runs, end of what ended.
  at: iso,
  state: z.enum(["running", "done", "failed", "stopped"]),
  href: z.string().optional(),
});
export type GoingOn = z.infer<typeof GoingOn>;
export const WhatsGoingOn = z.object({ running: z.array(GoingOn), waiting: int, ended: z.array(GoingOn) });
export type WhatsGoingOn = z.infer<typeof WhatsGoingOn>;

// ---------- events (SSE payload) ----------

export const ChangeEvent = z.object({
  type: z.enum(["report", "integration", "plan", "job", "host", "pairing", "storage", "homelab"]),
  id: z.string(),
  at: iso,
});

// ---------- print (CUPS queue on the hub host) ----------

export const PrintJob = z.object({
  id: int,
  title: z.string(),
  sizeBytes: int,
  owner: z.string(),
  rank: z.string(), // "active" or "1st", "2nd", ...
  status: z.string().nullable(), // CUPS job status message, e.g. a conversion error
  failed: z.boolean(), // CUPS could not process the file; it will not print, cancel it
});
export const PrintQueueState = z.enum(["idle", "printing", "stopped"]);
export const PrintStatus = z.discriminatedUnion("configured", [
  z.object({ configured: z.literal(false), reason: z.string() }),
  z.object({
    configured: z.literal(true),
    queue: z.string(),
    printerOn: z.boolean().nullable(), // null: device URI could not be parsed
    state: PrintQueueState,
    reasons: z.array(z.string()),
    jobs: z.array(PrintJob),
  }),
]);
export const PrintSubmitResult = z.object({ jobId: int });
// CUPS accepts only ranges that start at 1 or later and strictly ascend without overlap: "1-3,5" is fine, "0",
// "5-2", "3-5,1-2" and "5,5" are rejected by lp ("Bad page-ranges values"), checked against CUPS 2.4.10.
export function pageRangesAscending(s: string): boolean {
  let prev = 0;
  return s.split(",").every((part) => {
    const [a = 0, b = a] = part.split("-").map(Number);
    const ok = a > prev && b >= a;
    prev = b;
    return ok;
  });
}

export const PrintSettings = z.object({
  copies: z.coerce.number().int().min(1).max(99).default(1),
  orientation: z.enum(["auto", "portrait", "landscape"]).default("auto"),
  color: z.enum(["auto", "color", "monochrome"]).default("auto"),
  sides: z.enum(["one-sided", "two-sided-long-edge", "two-sided-short-edge"]).default("one-sided"),
  pageRanges: z
    .string()
    .max(100)
    .regex(/^\d+(-\d+)?(,\d+(-\d+)?)*$/)
    .refine(pageRangesAscending)
    .optional(),
  numberUp: z.coerce
    .number()
    .refine((n) => [1, 2, 4, 6, 9, 16].includes(n))
    .default(1),
  pageSet: z.enum(["all", "odd", "even"]).default("all"),
  outputOrder: z.enum(["normal", "reverse"]).default("normal"),
  printScaling: z.enum(["auto", "auto-fit", "fit", "fill", "none"]).default("auto"),
});
// Further `ppd.<Key>=<Choice>` params are checked against the queue's PPD options by the hub.
export const PrintSubmitQuery = PrintSettings.loose();
// One PPD option of the queue (`lpoptions -p <queue> -l`).
export const PrintOption = z.object({
  key: z.string(),
  label: z.string(),
  choices: z.array(z.string()),
  default: z.string().nullable(),
});
export const PrintOptionList = z.object({ options: z.array(PrintOption) });
export const PrintJobParam = z.object({ id: z.coerce.number().int().positive().max(999999999) });
// Upload size cap: the hub's body limit, checked by the web before uploading.
export const PRINT_MAX_BYTES = 16 * 1024 * 1024;

// ---------- scan (eSCL scanner on the LAN) ----------

export const ScanSource = z.enum(["Platen", "Adf"]); // glass, document feeder
export const ScanColorMode = z.enum(["RGB24", "Grayscale8", "BlackAndWhite1"]);
export const ScanFormat = z.enum(["application/pdf", "image/jpeg"]);
export const ScanIntent = z.enum(["Document", "Photo", "TextAndGraphic"]);
export const ScanRegion = z.enum(["a4", "letter", "a5", "photo10x15", "full"]);
// Preset sizes in 1/300 inch; "full" is the source's own maximum.
export const SCAN_REGION_SIZES = {
  a4: [2480, 3508],
  letter: [2550, 3300],
  a5: [1748, 2480],
  photo10x15: [1181, 1772],
} as const;
export const ScanSettings = z.object({
  source: ScanSource,
  colorMode: ScanColorMode,
  resolution: z.number().int().min(50).max(2400),
  format: ScanFormat,
  intent: ScanIntent,
  region: ScanRegion,
});
const ScanSourceCaps = z.object({
  colorModes: z.array(ScanColorMode).min(1),
  resolutions: z.array(z.number().int().positive()).min(1),
  formats: z.array(ScanFormat).min(1),
  intents: z.array(ScanIntent).min(1),
  maxWidth: z.number().int().positive(), // 1/300 inch
  maxHeight: z.number().int().positive(),
  minPageWidth: z.number().int().positive(),
  minPageHeight: z.number().int().positive(),
});
export const ScanCapabilities = z.object({ platen: ScanSourceCaps.nullable(), adf: ScanSourceCaps.nullable() });
export const ScanDeviceState = z.enum(["Idle", "Processing", "Testing", "Stopped", "Down"]);
export const ScanInfo = z.discriminatedUnion("configured", [
  z.object({ configured: z.literal(false), reason: z.string() }),
  z.object({
    configured: z.literal(true),
    reachable: z.boolean(), // false: scanner switched off or unreachable
    state: ScanDeviceState.nullable(),
    adfState: z.string().nullable(), // eSCL AdfState, e.g. ScannerAdfLoaded / ScannerAdfEmpty
    scanning: z.boolean(), // a scan started by this hub is in flight
    capabilities: ScanCapabilities.nullable(), // last known; null until the scanner has answered once
  }),
]);
export const ScanFile = z.object({
  id: z.uuid(),
  name: z.string(),
  mime: ScanFormat,
  bytes: int,
  pages: int,
  summary: z.string(),
  createdAt: iso,
});
export const ScanResult = z.object({ scans: z.array(ScanFile) });
export const ScanIdParam = z.object({ id: z.uuid() });
export const ScanFileQuery = z.object({ download: z.enum(["0", "1"]).default("0") });
// JSON body (not a query): the content type forces a CORS preflight, like the other print routes.
export const ScanPrintBody = PrintSettings.pick({ copies: true, sides: true });

// GET /api/traces: model requests (metadata only), newest first, and how capture is doing per host.
export const TraceQuery = z.object({
  host: z.string().max(100).optional(),
  project: z.string().max(1024).optional(),
  model: z.string().max(200).optional(),
  tool: z.string().max(200).optional(),
  session: z.string().max(200).optional(),
  // Matches inside project, model, session or a tool name.
  q: z.string().max(200).optional(),
  // A `nextBefore` cursor from the previous page.
  before: z
    .string()
    .regex(/^\d{1,15}~[^~]{1,100}~[0-9a-f]{16}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export const TraceView = LlmTrace.extend({ hostId: z.string(), hostName: z.string() });
export const TraceList = z.object({
  traces: z.array(TraceView),
  // Pass as `before` for the next (older) page; null on the last page.
  nextBefore: z.string().nullable(),
  // First page only (no `before`): filter choices from the last 7 days, and capture per host.
  models: z.array(z.string()).optional(),
  projects: z.array(z.string()).optional(),
  tools: z.array(z.string()).optional(),
  pipeline: z
    .array(
      z.object({
        hostId: z.string(),
        hostName: z.string(),
        lastReportAt: iso,
        // A batch arrived in the last 15 minutes.
        capturing: z.boolean(),
        lastBatch: int,
        lastDropped: int,
        droppedTotal: int,
        count24h: int,
        tokens24h: int,
        stored: int,
        lastTraceAt: iso.nullable(),
      }),
    )
    .optional(),
  retentionDays: int,
});
