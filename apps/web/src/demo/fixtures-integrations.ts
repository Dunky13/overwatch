// Fictional homelab integrations: a small Proxmox cluster, firewall, k3s, forges and two printers.
import type { z } from "zod";
import type {
  HomelabView,
  WhatsGoingOn,
  ForgesSnapshot,
  IntegrationDetail,
  IntegrationStatus,
  K3sSnapshot,
  OpnsenseSnapshot,
  PodLogs,
  Overview,
  PiUpdateList,
  Printer3dSnapshot,
  PrinterInfo,
  ProxmoxSnapshot,
  TailscaleSnapshot,
} from "@overwatch/protocol";
import { projectHref } from "../links.tsx";
import { DAY, GIB, HOUR, MIN, ago, ahead, hostSummaries, projects, queueList, projectAt } from "./fixtures.ts";

// ---------- Proxmox ----------

const guest = (
  vmid: number,
  type: "qemu" | "lxc",
  name: string,
  node: string,
  status: string,
  cpu: number,
  memGiB: number,
  maxMemGiB: number,
  diskGiB: number,
  maxDiskGiB: number,
  tags: string[] = [],
  template = false,
) => ({
  vmid,
  type,
  name,
  node,
  status,
  template,
  cpu,
  maxcpu: type === "qemu" ? 4 : 2,
  mem: status === "running" ? memGiB * GIB : 0,
  maxmem: maxMemGiB * GIB,
  disk: diskGiB * GIB,
  maxdisk: maxDiskGiB * GIB,
  netin: status === "running" ? 1.2e9 : 0,
  netout: status === "running" ? 3.4e8 : 0,
  uptime: status === "running" ? 14 * 86400 : 0,
  tags,
});

const guests = [
  guest(100, "lxc", "dns-1", "cirrus", "running", 0.02, 0.2, 0.5, 2, 8, ["infra"]),
  guest(101, "lxc", "media", "cirrus", "running", 0.18, 2.4, 4, 41, 120, ["media"]),
  guest(102, "lxc", "wiki", "cirrus", "running", 0.04, 0.9, 2, 6, 16, ["docs"]),
  guest(103, "qemu", "git", "cirrus", "running", 0.07, 3.1, 4, 58, 100, ["infra"]),
  guest(104, "qemu", "ci-runner", "cirrus", "running", 0.46, 6.2, 8, 33, 80, ["ci"]),
  guest(105, "lxc", "vault", "cumulus", "running", 0.01, 0.3, 1, 1, 8, ["infra"]),
  guest(106, "qemu", "win-test", "cumulus", "stopped", 0, 0, 8, 38, 120, ["scratch"]),
  guest(107, "lxc", "paperless", "cumulus", "running", 0.05, 1.6, 2, 19, 50, ["docs"]),
  guest(9000, "qemu", "debian-template", "cirrus", "stopped", 0, 0, 2, 3, 20, [], true),
];

const task = (
  n: number,
  node: string,
  type: string,
  status: string | null,
  startedMinAgo: number,
  durMin: number | null,
) => ({
  upid: `UPID:${node}:0000${n}A1B:00BC${n}F:67A1F0${n}:${type}:101:root@pam:`,
  node,
  type,
  user: "root@pam",
  status,
  startedAt: ago(startedMinAgo * MIN),
  endedAt: durMin === null ? null : ago((startedMinAgo - durMin) * MIN),
});

export const proxmox: z.input<typeof ProxmoxSnapshot> = {
  nodes: [
    { node: "cirrus", status: "online", cpu: 0.22, maxcpu: 24, mem: 87 * GIB, maxmem: 128 * GIB, uptime: 43 * 86400 },
    { node: "cumulus", status: "online", cpu: 0.06, maxcpu: 8, mem: 9 * GIB, maxmem: 32 * GIB, uptime: 18 * 86400 },
  ],
  guests,
  storage: [
    { storage: "local-zfs", node: "cirrus", status: "available", used: 2.1e12, total: 4.0e12 },
    { storage: "local", node: "cumulus", status: "available", used: 0.12e12, total: 0.46e12 },
    { storage: "backup-nas", node: "cirrus", status: "available", used: 5.8e12, total: 7.2e12 },
  ],
  tasks: [
    task(1, "cirrus", "vzdump", "OK", 190, 11),
    task(2, "cirrus", "qmstart", "OK", 90, 1),
    task(3, "cumulus", "vzdump", "OK", 188, 4),
    task(4, "cirrus", "vzdump", null, 3, null),
  ],
  nextId: 108,
  backups: {
    jobs: [
      {
        id: "backup-nightly",
        enabled: true,
        schedule: "02:30",
        storage: "backup-nas",
        nextRunAt: ahead(5 * HOUR),
        vmids: [100, 101, 102, 103, 105, 107],
      },
      {
        id: "backup-weekly-scratch",
        enabled: false,
        schedule: "sun 04:00",
        storage: "backup-nas",
        nextRunAt: null,
        vmids: [106],
      },
    ],
    guests: [
      {
        vmid: 100,
        lastOkAt: ago(8 * HOUR),
        lastOkStorage: "backup-nas",
        lastAttempt: { at: ago(8 * HOUR), ok: true },
        job: "enabled",
        known: true,
      },
      {
        vmid: 101,
        lastOkAt: ago(8 * HOUR),
        lastOkStorage: "backup-nas",
        lastAttempt: { at: ago(8 * HOUR), ok: true },
        job: "enabled",
        known: true,
      },
      {
        vmid: 102,
        lastOkAt: ago(8 * HOUR),
        lastOkStorage: "backup-nas",
        lastAttempt: { at: ago(8 * HOUR), ok: true },
        job: "enabled",
        known: true,
      },
      // Failing for a while: the stale-backup warning.
      {
        vmid: 103,
        lastOkAt: ago(11 * DAY),
        lastOkStorage: "backup-nas",
        lastAttempt: { at: ago(8 * HOUR), ok: false },
        job: "enabled",
        known: true,
      },
      { vmid: 104, lastOkAt: null, lastOkStorage: null, lastAttempt: null, job: "none", known: true },
      {
        vmid: 105,
        lastOkAt: ago(8 * HOUR),
        lastOkStorage: "backup-nas",
        lastAttempt: { at: ago(8 * HOUR), ok: true },
        job: "enabled",
        known: true,
      },
      {
        vmid: 106,
        lastOkAt: ago(40 * DAY),
        lastOkStorage: "backup-nas",
        lastAttempt: { at: ago(40 * DAY), ok: true },
        job: "disabled",
        known: true,
      },
      {
        vmid: 107,
        lastOkAt: ago(8 * HOUR),
        lastOkStorage: "backup-nas",
        lastAttempt: { at: ago(8 * HOUR), ok: true },
        job: "enabled",
        known: true,
      },
    ],
    historySince: ago(45 * DAY),
    lastRuns: [
      {
        node: "cirrus",
        upid: "UPID:cirrus:0000A1B:00BC1F:67A1F01:vzdump::root@pam:",
        ok: false,
        status: "job errors",
        endedAt: ago(8 * HOUR),
      },
      {
        node: "cumulus",
        upid: "UPID:cumulus:0000B2C:00BC2F:67A1F02:vzdump::root@pam:",
        ok: true,
        status: "OK",
        endedAt: ago(8 * HOUR),
      },
    ],
    errors: [],
  },
};

// ---------- OPNsense ----------

const lease = (n: number, hostname: string | null) => ({
  ip: `10.42.20.${n}`,
  mac: `02:00:5e:10:00:${n.toString(16).padStart(2, "0")}`,
  hostname,
  state: "active",
});
const override = (uuid: string, hostname: string, ip: string, description: string) => ({
  uuid,
  hostname,
  domain: "lab.example.net",
  ip,
  description,
});
const caddy = (uuid: string, name: string, detail: string) => ({ uuid, name, detail });

export const opnsense: z.input<typeof OpnsenseSnapshot> = {
  system: { name: "fw-demo", version: "25.7.4" },
  firmware: { status: "ok", message: "Updates are available", updatesAvailable: true, needsReboot: false },
  gateways: [
    { name: "WAN_DHCP", address: "203.0.113.1", status: "online", delayMs: 9.4, lossPercent: 0 },
    { name: "WAN_BACKUP", address: "198.51.100.1", status: "online", delayMs: 31.8, lossPercent: 1.2 },
  ],
  interfaces: [
    { name: "WAN", device: "igc0", rxBytes: 8.2e12, txBytes: 1.1e12 },
    { name: "LAN", device: "igc1", rxBytes: 1.3e12, txBytes: 7.9e12 },
    { name: "IOT", device: "igc1.30", rxBytes: 4.1e10, txBytes: 6.0e10 },
  ],
  keaLeases: [
    lease(11, "atlas"),
    lease(12, "borealis"),
    lease(21, "dune"),
    lease(22, "ember"),
    lease(58, "glade"),
    lease(77, null),
  ],
  keaReservations: [
    { uuid: "r-0001", ip: "10.42.20.11", mac: "02:00:5e:10:00:0b", hostname: "atlas", description: "Workstation" },
    { uuid: "r-0002", ip: "10.42.20.21", mac: "02:00:5e:10:00:15", hostname: "dune", description: "k3s server" },
    { uuid: "r-0003", ip: "10.42.20.22", mac: "02:00:5e:10:00:16", hostname: "ember", description: "k3s agent" },
  ],
  unboundOverrides: [
    override("u-0001", "git", "10.42.10.13", "Forge"),
    override("u-0002", "wiki", "10.42.10.12", "Docs"),
    override("u-0003", "media", "10.42.10.11", "Media server"),
  ],
  caddy: {
    domains: [caddy("c-d1", "lab.example.net", "wildcard")],
    subdomains: [caddy("c-s1", "git.lab.example.net", "git"), caddy("c-s2", "wiki.lab.example.net", "wiki")],
    handles: [
      caddy("c-h1", "git", "reverse_proxy 10.42.10.13:3000"),
      caddy("c-h2", "wiki", "reverse_proxy 10.42.10.12:8080"),
    ],
    accessLists: [caddy("c-a1", "lan-only", "10.42.0.0/16")],
  },
  services: [
    { name: "unbound", description: "Unbound DNS", running: true },
    { name: "kea-dhcp4", description: "Kea DHCPv4", running: true },
    { name: "caddy", description: "Caddy reverse proxy", running: true },
    { name: "openvpn", description: "OpenVPN client", running: false },
  ],
};

// ---------- forges ----------

const repo = (
  fullName: string,
  openPrs: number,
  openIssues: number,
  ci: z.input<typeof ForgesSnapshot>["forges"][number]["repos"][number]["defaultBranchCi"],
) => ({
  fullName,
  defaultBranch: "main",
  openPrs,
  openIssues,
  htmlUrl: `https://git.example.com/${fullName}`,
  defaultBranchCi: ci,
});
const run = (
  repoName: string,
  id: string,
  status: "success" | "failure" | "running" | "queued",
  branch: string,
  startedMinAgo: number,
  durationSec: number | null,
) => ({
  repo: repoName,
  id,
  status,
  branch,
  ...(status === "queued" ? { queuedAt: ago(startedMinAgo * MIN) } : {}),
  startedAt: status === "queued" ? null : ago(startedMinAgo * MIN),
  durationSec,
  htmlUrl: `https://git.example.com/${repoName}/actions/runs/${id}`,
});

export const forges: z.input<typeof ForgesSnapshot> = {
  forges: [
    {
      name: "forge",
      kind: "forgejo",
      url: "https://git.example.com",
      error: null,
      repos: [
        repo("acme/acme-web", 2, 7, "success"),
        repo("acme/ledger-api", 1, 3, "failure"),
        repo("acme/infra-gitops", 0, 1, "success"),
        repo("acme/render-farm", 1, 0, "running"),
      ],
      prs: [
        {
          repo: "acme/acme-web",
          number: 214,
          title: "Invoice export button",
          author: "demo",
          updatedAt: ago(40 * MIN),
          htmlUrl: "https://git.example.com/acme/acme-web/pulls/214",
        },
        {
          repo: "acme/acme-web",
          number: 209,
          title: "Checkout: retry a declined card",
          author: "demo",
          updatedAt: ago(9 * HOUR),
          htmlUrl: "https://git.example.com/acme/acme-web/pulls/209",
        },
        {
          repo: "acme/ledger-api",
          number: 88,
          title: "Batch import: validate rows",
          author: "demo",
          updatedAt: ago(3 * HOUR),
          htmlUrl: "https://git.example.com/acme/ledger-api/pulls/88",
        },
        {
          repo: "acme/render-farm",
          number: 31,
          title: "Batch frames per GPU",
          author: "demo",
          updatedAt: ago(26 * HOUR),
          htmlUrl: "https://git.example.com/acme/render-farm/pulls/31",
        },
      ],
      runs: [
        run("acme/render-farm", "412", "running", "gpu-batching", 9, null),
        run("acme/ledger-api", "311", "failure", "main", 70, 142),
        run("acme/acme-web", "905", "success", "main", 130, 208),
        run("acme/acme-web", "904", "success", "invoice-export", 190, 215),
        run("acme/infra-gitops", "57", "queued", "main", 6, null),
        run("acme/ledger-api", "310", "success", "main", 1800, 139),
      ],
    },
  ],
};

// ---------- k3s ----------

const node = (name: string, cp: boolean, cpuUse: number, memGiB: number, memUse: number, pods: number) => ({
  name,
  ready: true,
  kubeletVersion: "v1.34.2+k3s1",
  cpuAllocatable: 4,
  memAllocatableBytes: memGiB * GIB,
  cpuUsage: cpuUse,
  memUsageBytes: memUse * GIB,
  podCount: pods,
  labels: Object.fromEntries([
    ["kubernetes.io/hostname", name],
    ...(cp ? [["node-role.kubernetes.io/control-plane", "true"]] : []),
  ]),
  controlPlane: cp,
  osImage: "Debian GNU/Linux 12 (bookworm)",
  kernelVersion: "6.6.62+rpt-rpi-v8",
});
const pod = (
  namespace: string,
  name: string,
  nodeName: string,
  phase: string,
  ready: number,
  restarts: number,
  containers = ["app"],
) => ({
  namespace,
  name,
  node: nodeName,
  phase,
  ready,
  containers,
  restarts,
  startedAt: ago(5 * DAY),
});

export const k3s: z.input<typeof K3sSnapshot> = {
  nodes: [
    node("dune", true, 0.7, 8, 3.9, 4),
    node("ember", false, 1.6, 4, 3.1, 3),
    node("glade", false, 0.4, 4, 1.8, 2),
  ],
  pods: [
    pod("kube-system", "coredns-6d8c4cb4d-xk2lp", "dune", "Running", 1, 0, ["coredns"]),
    pod("kube-system", "traefik-7f9d5b6c8-q9wzt", "dune", "Running", 1, 0, ["traefik"]),
    pod("kube-system", "metrics-server-5c7f6d8b4-lm4rn", "dune", "Running", 1, 1, ["metrics-server"]),
    pod("apps", "wiki-0", "ember", "Running", 1, 0, ["wiki"]),
    pod("apps", "uptime-kuma-7b5d9c4f6-r8v2s", "ember", "Running", 1, 0, ["uptime-kuma"]),
    pod("apps", "feed-reader-5d6c8f7b9-n4t7j", "glade", "Running", 2, 2, ["reader", "sidecar"]),
    pod("apps", "mqtt-broker-6c9f8d7b5-p2x8k", "glade", "Running", 1, 0, ["mosquitto"]),
    pod("monitoring", "node-exporter-4tqmz", "dune", "Running", 1, 0, ["node-exporter"]),
    pod("monitoring", "photo-sync-28934100-h7k2d", "ember", "Running", 0, 14, ["sync"]),
  ],
  upgradePlans: [
    {
      name: "server-plan",
      version: "v1.34.3+k3s1",
      applying: [],
      selector: { matchLabels: { "node-role.kubernetes.io/control-plane": "true" }, matchExpressions: [] },
    },
    {
      name: "agent-plan",
      version: "v1.34.3+k3s1",
      applying: [],
      selector: {
        matchLabels: {},
        matchExpressions: [{ key: "node-role.kubernetes.io/control-plane", operator: "DoesNotExist", values: [] }],
      },
    },
  ],
  latestK3s: "v1.34.3+k3s1",
  notReadyPods: [
    {
      namespace: "monitoring",
      name: "photo-sync-28934100-h7k2d",
      workload: "photo-sync",
      node: "ember",
      phase: "Running",
      reason: "CrashLoopBackOff",
      restarts: 14,
    },
  ],
  warningEvents: [
    {
      namespace: "monitoring",
      object: "pod/photo-sync-28934100-h7k2d",
      reason: "BackOff",
      message: "Back-off restarting failed container sync in pod photo-sync-28934100-h7k2d",
      count: 31,
      lastSeen: ago(2 * MIN),
    },
    {
      namespace: "apps",
      object: "pod/feed-reader-5d6c8f7b9-n4t7j",
      reason: "Unhealthy",
      message: "Readiness probe failed: HTTP probe failed with statuscode: 503",
      count: 3,
      lastSeen: ago(5 * HOUR),
    },
  ],
  totalRestarts: 17,
  metricsServer: true,
};

export const podLogs: z.input<typeof PodLogs> = {
  text: [
    "2025-12-18T09:14:02Z INFO  starting photo-sync 0.9.4",
    "2025-12-18T09:14:02Z INFO  scanning /mnt/photos",
    "2025-12-18T09:14:03Z ERROR cannot open /mnt/photos: permission denied",
    "2025-12-18T09:14:03Z FATAL exiting with code 1",
  ].join("\n"),
  truncated: false,
};

// ---------- tailscale, printers ----------

const device = (n: number, name: string, os: string, online: boolean, over: object = {}) => ({
  id: `d${n}`,
  name: `${name}.tail-demo.example.net`,
  hostname: name,
  os,
  addresses: [`100.64.0.${10 + n}`],
  online,
  lastSeen: online ? null : ago(3 * HOUR),
  authorized: true,
  keyExpiry: ahead(120 * DAY),
  keyExpiryDisabled: false,
  updateAvailable: false,
  tags: [],
  ...over,
});
export const tailscale: z.input<typeof TailscaleSnapshot> = {
  devices: [
    device(1, "atlas", "macOS", true),
    device(2, "borealis", "linux", true, { updateAvailable: true }),
    device(3, "cirrus", "linux", true, { tags: ["tag:server"] }),
    device(4, "dune", "linux", true, { tags: ["tag:k3s"], keyExpiry: ahead(6 * DAY) }),
    device(6, "fjord", "linux", false, { tags: ["tag:server"] }),
    device(9, "phone-demo", "iOS", true),
  ],
};

const marker = (name: string, colors: string[], level: number | null, cartridge: string) => ({
  name,
  colors,
  level,
  low: 10,
  high: 100,
  cartridge,
  state: "used",
  refilled: false,
});
export const printer: z.input<typeof PrinterInfo> = {
  model: "Acme InkJet 7000 series",
  firmware: "ACM2412A",
  state: "idle",
  stateReasons: [],
  powerSave: false,
  alerts: [{ source: "ipp", id: null, text: "Colour cartridge is running low", severity: "warning" }],
  markers: [
    marker("Black", ["#111111"], 78, "AC-950XL"),
    marker("Cyan / Magenta / Yellow", ["#00aeef", "#ec008c", "#fff200"], 9, "AC-951XL"),
  ],
  trays: [
    { name: "Main tray", widthMm: 210, heightMm: 297, mediaType: "plain", status: "ok" },
    { name: "Photo tray", widthMm: 102, heightMm: 152, mediaType: "photo", status: "empty" },
  ],
  mediaReady: ["iso_a4_210x297mm"],
  ppm: { mono: 22, color: 18 },
  uptimeSec: 5 * 86400,
  counters: {
    total: 8420,
    color: 2210,
    mono: 6210,
    simplexSheets: 3100,
    duplexSheets: 2660,
    jams: 4,
    mispicks: 11,
    scans: 380,
    flatbedScans: 310,
    adfScans: 70,
  },
  ewsUrl: null,
  supplyUrl: null,
  lastSeen: ago(20_000),
};

export const printer3d: z.input<typeof Printer3dSnapshot> = {
  state: "printing",
  job: {
    id: 412,
    name: "cable-chain-v3.bgcode",
    state: "printing",
    progress: 62,
    timePrintingSec: 5400,
    timeRemainingSec: 3300,
    thumbnail: null,
  },
  temps: { nozzle: 214.6, nozzleTarget: 215, bed: 59.8, bedTarget: 60 },
  pausedSince: null,
  history: [
    { id: 411, name: "spool-holder.bgcode", result: "finished", endedAt: ago(9 * HOUR), durationSec: 7260 },
    { id: 410, name: "bracket-test.bgcode", result: "stopped", endedAt: ago(30 * HOUR), durationSec: 410 },
    { id: 409, name: "gear-set.bgcode", result: "finished", endedAt: ago(3 * DAY), durationSec: 12480 },
  ],
  lastSeen: ago(15_000),
};

// ---------- integration list + details ----------

const status = (
  id: IntegrationStatus["id"],
  name: string,
  pollIntervalSec: number,
): z.input<typeof IntegrationStatus> => ({
  id,
  name,
  status: "ok",
  pollIntervalSec,
  lastPollAt: ago(pollIntervalSec * 400),
  lastError: null,
  reason: null,
});
export const integrationStatuses = [
  status("daemons", "Daemons", 30),
  status("proxmox", "Proxmox VE", 60),
  status("opnsense", "OPNsense", 60),
  status("forges", "Forges", 120),
  status("k3s", "k3s", 60),
  status("tailscale", "Tailscale", 120),
  status("printer", "Printer", 60),
  status("printer3d", "3D printer", 30),
];

const snapshots: Record<string, z.input<typeof IntegrationDetail>["snapshot"]> = {
  daemons: {
    id: "daemons",
    data: { hosts: hostSummaries.map((h) => ({ id: h.id, name: h.name, online: h.online, lastSeenAt: h.lastSeenAt })) },
  },
  proxmox: { id: "proxmox", data: proxmox },
  opnsense: { id: "opnsense", data: opnsense },
  forges: { id: "forges", data: forges },
  k3s: { id: "k3s", data: k3s },
  tailscale: { id: "tailscale", data: tailscale },
  printer: { id: "printer", data: printer },
  printer3d: { id: "printer3d", data: printer3d },
};
export const integrationDetail = (id: string): z.input<typeof IntegrationDetail> | null => {
  const st = integrationStatuses.find((s) => s.id === id);
  const snapshot = snapshots[id];
  return st && snapshot ? { status: st, snapshot } : null;
};

// ---------- overview ----------

const attn = (
  id: string,
  severity: "critical" | "warn" | "info",
  kind: string,
  title: string,
  detail: string,
  type: "host" | "project" | "integration" | "job" | "guest" | "repo",
  href: string,
  extra: { subject?: string; host?: { id: string; name: string }; path?: string } = {},
) => ({
  id,
  severity,
  kind,
  title,
  detail,
  source: { type, id: extra.subject ?? id, href },
  ...(extra.host ? { host: extra.host } : {}),
  ...(extra.path ? { path: extra.path } : {}),
});
const running = proxmox.guests.filter((g) => g.status === "running").length;

// As the hub derives them, from the projects and the forge above.
const looseEnds = [
  ...projects.flatMap((p) => {
    const g = p.git;
    if (!g) return [];
    const at = (kind: string, id: string, severity: "warn" | "info", title: string, detail: string) =>
      attn(`${id}:${p.hostId}:${p.path}`, severity, kind, `${p.name}${title}`, detail, "project", projectHref(p), {
        host: { id: p.hostId, name: p.hostName },
        path: p.path,
      });
    const changes = g.staged + g.modified + g.untracked;
    return [
      ...(changes > 0 && Date.now() - Date.parse(p.lastModified) > 3 * DAY
        ? [
            at(
              "uncommitted",
              "dirty",
              "warn",
              ": uncommitted changes older than 3 days",
              `${g.staged} staged, ${g.modified} modified, ${g.untracked} untracked on ${p.hostName}`,
            ),
          ]
        : []),
      ...(g.unpushedBranches.length > 0
        ? [
            at(
              "unpushed",
              "unpushed",
              "info",
              `: ${g.unpushedBranches.length} branch(es) never pushed`,
              g.unpushedBranches.join(", "),
            ),
          ]
        : []),
      ...(g.remotes.length === 0
        ? [at("no-remote", "no-remote", "info", " has no remote", `${p.path} on ${p.hostName}`)]
        : []),
    ];
  }),
  ...forges.forges.flatMap((f) =>
    f.repos
      .filter((r) => r.openPrs > 0)
      .map((r) =>
        attn(
          `prs:${f.name}:${r.fullName}`,
          "info",
          "prs-waiting",
          `${r.openPrs} open PR(s) on ${r.fullName}`,
          f.name,
          "repo",
          `/projects?${new URLSearchParams({ repo: `${f.name}:${r.fullName}` })}`,
          { subject: r.fullName },
        ),
      ),
  ),
];

export const overview: z.input<typeof Overview> = {
  generatedAt: ago(5_000),
  attention: [
    attn(
      "host-silent:fjord",
      "warn",
      "host-silent",
      "fjord stopped reporting",
      "No report for 3 hours",
      "host",
      "/hosts/fjord",
      { host: { id: "fjord", name: "fjord" } },
    ),
    attn(
      "ci:forge:acme/ledger-api",
      "critical",
      "ci-failing",
      "CI failing on acme/ledger-api@main",
      "forge",
      "repo",
      "/projects?repo=forge%3Aacme%2Fledger-api",
      { subject: "acme/ledger-api" },
    ),
    attn(
      "disk:borealis:/data",
      "warn",
      "disk-full",
      "borealis: /data is 88% full",
      "480 GB free of 4 TB",
      "host",
      `/storage?${new URLSearchParams({ disk: "host:borealis:/data" })}`,
      { host: { id: "borealis", name: "borealis" } },
    ),
    attn(
      "job-failed:atlas:211",
      "warn",
      "agent-job-failed",
      "Agent job failed: terraform plan",
      "infra-gitops, exit 1 on atlas",
      "job",
      "/queue?job=atlas%3A211",
      { subject: "atlas:211", host: { id: "atlas", name: "atlas" } },
    ),
    attn(
      "backup-103",
      "warn",
      "backup-stale",
      "git (103) has no backup for 11 days",
      "The nightly job failed 8 hours ago.",
      "guest",
      "/homelab/guests/103",
    ),
    attn(
      "pod-photo-sync",
      "warn",
      "pod-not-ready",
      "photo-sync is crash-looping",
      "monitoring/photo-sync restarted 14 times on ember.",
      "integration",
      `/cluster?${new URLSearchParams({ pod: "monitoring/photo-sync-28934100-h7k2d" })}`,
    ),
    attn(
      "pairing:glade",
      "warn",
      "pairing-pending",
      "New machine waiting to pair: glade",
      "Compare code 482913 with the one shown on the machine, then approve or reject",
      "host",
      "/hosts?pairing=glade",
    ),
    attn(
      "pi-throttled:ember",
      "warn",
      "pi-throttled",
      "ember: Raspberry Pi is throttled",
      "get_throttled = 0x1 (under-voltage)",
      "host",
      "/hosts/ember",
      { host: { id: "ember", name: "ember" } },
    ),
    attn(
      "homelab:app-updates",
      "info",
      "guest-app-updates",
      "2 apps can be updated",
      "wiki to 2.6.0, paperless to 2.20.1",
      "integration",
      "/homelab#updates",
    ),
    attn(
      "config-drift:borealis",
      "info",
      "config-drift",
      "Agent config on borealis differs from atlas: 1 file, 1 skill",
      "~/.claude/CLAUDE.md (differs), skill api-design (missing)",
      "host",
      "/hosts/borealis",
      { host: { id: "borealis", name: "borealis" } },
    ),
    ...looseEnds,
    attn(
      "daemon-outdated:borealis",
      "info",
      "daemon-outdated",
      "borealis: daemon 0.1.9 is outdated",
      "Latest release 0.2.0",
      "host",
      "/hosts/borealis",
      { host: { id: "borealis", name: "borealis" } },
    ),
  ],
  summary: {
    hostsTotal: hostSummaries.length,
    hostsOnline: hostSummaries.filter((h) => h.online).length,
    hostsAsleep: 0,
    fullestDisk: hostSummaries
      .map((h) => ({ name: `${h.name}: ${h.diskMaxMount}`, percent: h.diskMaxPercent ?? 0 }))
      .reduce((a, b) => (b.percent > a.percent ? b : a)),
    projectsTotal: projects.length,
    projectsDirty: projects.filter((p) => p.flags.includes("dirty")).length,
    guestsRunning: running,
    guestsTotal: proxmox.guests.filter((g) => !g.template).length,
    podsNotReady: k3s.notReadyPods.length,
    openPrs: forges.forges.flatMap((f) => f.repos).reduce((a, r) => a + r.openPrs, 0),
    failingCi: forges.forges.flatMap((f) => f.repos).filter((r) => r.defaultBranchCi === "failure").length,
    queueRunning: queueList.jobs.filter((j) => j.state === "running").length,
    queueWaiting: queueList.jobs.filter((j) => j.state === "queued").length,
  },
  integrations: integrationStatuses,
  dryRun: true,
};

const update = (vmid: number, name: string, node: string, slug: string, version: string, latest: string) => ({
  vmid,
  name,
  node,
  checkedAt: ago(20 * MIN),
  os: { id: "debian", pending: 0, security: 0, listsAt: ago(DAY), rebootRequired: false },
  app: { slug, version, repo: `demo/${slug}` },
  latest: { version: latest, url: `https://example.com/${slug}/releases` },
  appUpdate: version !== latest,
  error: null,
});
const aligned = (vmid: number, name: string, node: string, n: number) => ({
  vmid,
  name,
  node,
  status: "running",
  mac: `02:00:5e:10:0a:${n}`,
  ip: `10.42.10.${n}`,
  routes: [
    {
      uuid: `c-h${vmid}`,
      subdomain: `c-s${vmid}`,
      fqdn: `${name}.lab.example.net`,
      hosts: [`10.42.10.${n}`],
      port: "8080",
      on: true,
      siteOn: true,
      live: true,
      held: false,
      own: false,
    },
  ],
  problems: [],
});
export const homelab: z.input<typeof HomelabView> = {
  lanes: [],
  updates: {
    guests: [
      update(100, "dns-1", "cirrus", "adguard", "0.107.71", "0.107.71"),
      update(101, "media", "cirrus", "media", "10.11.4", "10.11.4"),
      update(102, "wiki", "cirrus", "wiki", "2.5.3", "2.6.0"),
      update(105, "vault", "cumulus", "vaultwarden", "1.35.2", "1.35.2"),
      update(107, "paperless", "cumulus", "paperless", "2.19.6", "2.20.1"),
    ],
    unchecked: [],
  },
  findings: [],
  securityUnchecked: [],
  devices: [],
  suggestions: [],
  alignment: {
    guests: [
      aligned(102, "wiki", "cirrus", 12),
      {
        ...aligned(107, "paperless", "cumulus", 17),
        problems: [
          {
            title: "Reserved as documents",
            detail: "The DHCP reservation of 10.42.10.17 should say paperless.",
            fix: { kind: "rename-reservation", uuid: "r-0107" },
            effect: "none",
          },
        ],
      },
    ],
    leftovers: [
      {
        what: "hostname",
        name: "old-notes.lab.example.net",
        problem: {
          title: "Has no route",
          detail: "The name is still in Caddy, but nothing is set up behind it.",
          fix: { kind: "delete-hostname", uuid: "c-s3" },
          effect: "delete",
        },
      },
    ],
    notChecked: [],
    unapplied: [],
    following: false,
  },
};

// The same jobs as on the Agent queue page, so the two never disagree.
const jobsNow = queueList.jobs
  .filter((j) => j.startedAt !== null)
  .map((j) => ({
    id: `job:${j.hostId}:${j.id}`,
    kind: "job" as const,
    title: j.title ?? `Job ${j.id}`,
    project: j.project?.split("/").at(-1) ?? null,
    where: j.hostName,
    at: j.finishedAt ?? j.startedAt ?? ago(0),
    state: j.finishedAt === null ? ("running" as const) : j.exitCode === 0 ? ("done" as const) : ("failed" as const),
    href: `/queue?${new URLSearchParams({ job: `${j.hostId}:${j.id}` })}`,
  }));

export const goingOn: z.input<typeof WhatsGoingOn> = {
  running: [
    {
      id: "thread:atlas:atlas-1",
      kind: "thread",
      title: "Add CSV batch import",
      project: "ledger-api",
      where: "atlas",
      at: ago(8 * MIN),
      state: "running",
      href: projectAt("atlas", "ledger-api"),
    },
    ...jobsNow.filter((j) => j.state === "running"),
  ],
  waiting: queueList.jobs.filter((j) => j.kind !== "lease" && j.state === "queued").length,
  ended: [
    ...jobsNow.filter((j) => j.state !== "running"),
    {
      id: "ci:forge:acme/ledger-api:311",
      kind: "ci",
      title: "CI of ledger-api, main",
      project: "acme/ledger-api",
      where: "forge",
      at: ago(70 * MIN),
      state: "failed",
      href: "https://git.example.com/acme/ledger-api/actions/runs/311",
    },
    {
      id: "thread:atlas:atlas-2",
      kind: "thread",
      title: "Invoice export button",
      project: "acme-web",
      where: "atlas",
      at: ago(3 * HOUR),
      state: "done",
      href: projectAt("atlas", "acme-web"),
    },
  ],
};

const pi = (name: string, pending: number, security: number, more: object = {}) => ({
  hostId: name,
  name,
  online: true,
  asleep: false,
  controlPlane: false,
  blocked: null,
  check: { ok: true as const, checkedAt: ago(2 * HOUR), pending, security, removes: [], refreshError: null },
  job: null,
  ...more,
});
export const piUpdates: z.input<typeof PiUpdateList> = {
  pis: [pi("ember", 23, 4), pi("dune", 0, 0, { controlPlane: true })],
  drift: {
    compared: [
      { name: "ember", behind: 1 },
      { name: "dune", behind: 0 },
    ],
    notCompared: [],
    shared: 611,
    packages: [
      {
        name: "openssl",
        versions: [
          { version: "3.0.17-1", on: ["dune"] },
          { version: "3.0.16-1", on: ["ember"] },
        ],
      },
    ],
  },
};
