// Generated time series, usage, traces and the remaining small fixtures of the demo.
import { z } from "zod";
import type {
  ActionList,
  ActivityList,
  AlertsStatus,
  AuditList,
  CatalogList,
  MetricCatalog,
  MetricSeries,
  Plan,
  PrintOptionList,
  ProjectActivity,
  PrintStatus,
  ScanInfo,
  ScanResult,
  TraceList,
  UsageQuery,
  UsageResponse,
} from "@overwatch/protocol";
import {
  DAY,
  GIB,
  HOUR,
  MIN,
  ago,
  ahead,
  dayAgo,
  hash,
  hostDetails,
  hostSummaries,
  projects,
  projectAt,
  rng,
} from "./fixtures.ts";

import { proxmox } from "./fixtures-integrations.ts";

// ---------- metrics ----------

const allHosts = hostSummaries.map((h) => h.id);
const workstations = ["atlas", "borealis"];
const SCOPES: Record<string, string[]> = {
  "host.cpu": allHosts,
  "host.mem": allHosts,
  "host.disk.max": allHosts,
  "host.load1": allHosts,
  "host.net.rx": allHosts,
  "host.net.tx": allHosts,
  "host.temp.max": ["atlas", "borealis", "cirrus", "dune", "ember"],
  "host.gpu": ["borealis"],
  "host.gpu.mem": ["borealis"],
  "host.gpu.temp": ["borealis"],
  "proxmox.guest.cpu": ["100", "101", "102", "103", "104", "105", "106", "107"],
  "proxmox.guest.mem": ["100", "101", "102", "103", "104", "105", "106", "107"],
  "containers.running": ["borealis"],
  "projects.dirty": workstations,
  "projects.total": workstations,
  "skills.count": workstations,
  "agent.queue.running": workstations,
  "agent.queue.waiting": workstations,
  "agent.job.wait": workstations,
  "agent.job.peakmem": workstations,
  "llm.threads.active24h": workstations,
  "llm.threads.total": workstations,
  "gateway.delay": ["WAN_DHCP", "WAN_BACKUP"],
  "gateway.loss": ["WAN_DHCP", "WAN_BACKUP"],
  "dhcp.leases": ["kea"],
  "k3s.pods.not-ready": ["k3s"],
  "printer.ink": ["Black", "Cyan / Magenta / Yellow"],
  "printer.pages": ["printer"],
};
export const metricCatalog: z.input<typeof MetricCatalog> = {
  series: Object.entries(SCOPES).map(([series, scopes]) => ({ series, scopes })),
};

type Curve = { base: number; amp: number; noise: number; min?: number; max?: number };
// Today's value anchors the curve so the charts agree with the host tables.
function curve(series: string, scope: string): Curve {
  const h = hostSummaries.find((x) => x.id === scope);
  const cpu = h?.cpuPercent ?? 20;
  const mem = h?.memUsedBytes && h.memTotalBytes ? (h.memUsedBytes / h.memTotalBytes) * 100 : 50;
  switch (series) {
    case "host.cpu":
      return { base: cpu, amp: 14, noise: 7, min: 1, max: 100 };
    case "host.mem":
      return { base: mem, amp: 4, noise: 1.5, min: 1, max: 100 };
    case "host.disk.max":
      return { base: h?.diskMaxPercent ?? 40, amp: 0.4, noise: 0.1, max: 100 };
    case "host.load1":
      return { base: cpu / 20, amp: 0.8, noise: 0.4, min: 0 };
    case "host.net.rx":
      return { base: 4e6 + (hash(scope) % 9) * 1e6, amp: 3e6, noise: 2.5e6, min: 0 };
    case "host.net.tx":
      return { base: 1e6 + (hash(scope) % 5) * 4e5, amp: 8e5, noise: 6e5, min: 0 };
    case "host.temp.max":
      return { base: 48 + (hash(scope) % 20), amp: 5, noise: 1.5 };
    case "host.gpu":
      return { base: 40, amp: 30, noise: 12, min: 0, max: 100 };
    case "host.gpu.mem":
      return { base: 60, amp: 12, noise: 3, min: 0, max: 100 };
    case "host.gpu.temp":
      return { base: 62, amp: 7, noise: 2 };
    case "proxmox.guest.cpu":
      return { base: 4 + (hash(scope) % 12), amp: 3, noise: 2, min: 0, max: 100 };
    case "proxmox.guest.mem": {
      const used = proxmox.guests.find((g) => String(g.vmid) === scope)?.mem ?? 0;
      return { base: used, amp: 0.05 * used, noise: 0.02 * used, min: 0 };
    }
    case "gateway.delay":
      return { base: scope === "WAN_DHCP" ? 9 : 32, amp: 3, noise: 2.5, min: 1 };
    case "gateway.loss":
      return { base: scope === "WAN_DHCP" ? 0.1 : 1, amp: 0.4, noise: 0.5, min: 0 };
    case "agent.queue.running":
      return { base: 1, amp: 0.8, noise: 0.5, min: 0 };
    case "agent.queue.waiting":
      return { base: 1, amp: 1.2, noise: 0.8, min: 0 };
    case "agent.job.wait":
      return { base: 40_000, amp: 30_000, noise: 25_000, min: 0 };
    case "agent.job.peakmem":
      return { base: 2 * GIB, amp: GIB, noise: 0.8 * GIB, min: 0 };
    case "projects.dirty":
      return { base: 2, amp: 1, noise: 0.5, min: 0 };
    case "projects.total":
      return { base: 5, amp: 0, noise: 0 };
    case "skills.count":
      return { base: 8, amp: 0, noise: 0 };
    case "llm.threads.active24h":
      return { base: 4, amp: 2, noise: 1, min: 0 };
    case "llm.threads.total":
      return { base: 250, amp: 3, noise: 0 };
    case "containers.running":
      return { base: 2, amp: 0, noise: 0 };
    case "dhcp.leases":
      return { base: 18, amp: 3, noise: 1, min: 0 };
    case "k3s.pods.not-ready":
      return { base: 1, amp: 0, noise: 0.4, min: 0 };
    case "printer.pages":
      return { base: 8000, amp: 0, noise: 0 };
    default:
      return { base: 10, amp: 3, noise: 2 };
  }
}

export function metricSeries(
  series: string,
  scope: string | null,
  fromMs: number,
  toMs: number,
): z.input<typeof MetricSeries> | null {
  if (!(series in SCOPES)) return null;
  const c = curve(series, scope ?? "");
  const r = rng(hash(series + scope));
  const offlineSince = scope === "fjord" ? NOW_OFFLINE : Infinity;
  const n = 96;
  const step = Math.max(5 * MIN, (toMs - fromMs) / (n - 1));
  const points = Array.from({ length: Math.floor((toMs - fromMs) / step) + 1 }, (_, i) => fromMs + i * step)
    .filter((t) => t <= offlineSince)
    .map((t, i, all) => {
      const day = Math.sin((2 * Math.PI * (t - 6 * HOUR)) / DAY);
      let v = c.base + c.amp * day + (r() - 0.5) * 2 * c.noise;
      // Monotonic series: ink drains, the page counter climbs.
      if (series === "printer.ink")
        v = (scope === "Black" ? 78 : 9) + (all.length - i) * (scope === "Black" ? 0.12 : 0.05);
      if (series === "printer.pages") v = c.base - (all.length - i) * 4;
      if (c.min !== undefined) v = Math.max(c.min, v);
      if (c.max !== undefined) v = Math.min(c.max, v);
      return { t: new Date(t).toISOString(), v: Math.round(v * 100) / 100 };
    });
  return { series, scope, resolution: "5m", points };
}
const NOW_OFFLINE = Date.now() - 3 * HOUR;

// ---------- usage ----------

const GROUPS: Record<string, { key: string; label: string; w: number; price: number }[]> = {
  model: [
    { key: "claude-opus-5-5", label: "claude-opus-5-5", w: 0.46, price: 22 },
    { key: "claude-sonnet-5-5", label: "claude-sonnet-5-5", w: 0.38, price: 8 },
    { key: "claude-haiku-5-5", label: "claude-haiku-5-5", w: 0.1, price: 2 },
    { key: "gpt-6-demo", label: "gpt-6-demo", w: 0.06, price: 9 },
  ],
  host: [
    { key: "atlas", label: "atlas", w: 0.62, price: 9 },
    { key: "borealis", label: "borealis", w: 0.38, price: 9 },
  ],
  project: [
    { key: "/Users/demo/code/ledger-api", label: "ledger-api", w: 0.35, price: 9 },
    { key: "/Users/demo/code/acme-web", label: "acme-web", w: 0.3, price: 9 },
    { key: "/home/demo/src/render-farm", label: "render-farm", w: 0.22, price: 9 },
    { key: "/Users/demo/code/infra-gitops", label: "infra-gitops", w: 0.13, price: 9 },
  ],
  source: [
    { key: "claude", label: "Claude Code", w: 0.84, price: 9 },
    { key: "codex", label: "Codex", w: 0.16, price: 9 },
  ],
};
const RANGE_DAYS = { today: 1, "7d": 7, "30d": 30, "90d": 90, "6m": 180 } as const;
export type UsageParams = z.output<typeof UsageQuery>;

export function usage({ range, groupBy, metric }: UsageParams): z.input<typeof UsageResponse> {
  const nDays = RANGE_DAYS[range];
  const r = rng(hash(range + groupBy));
  const dayTotals = Array.from({ length: nDays }, (_, i) => {
    const date = new Date(Date.now() - (nDays - 1 - i) * DAY);
    const weekend = date.getDay() === 0 || date.getDay() === 6;
    return {
      date: date.toISOString().slice(0, 10),
      tokens: Math.round((weekend ? 3e6 : 9e6) * (0.5 + r()) * (1 + i / (nDays * 3))),
    };
  });
  const value = (tokens: number, price: number) => (metric === "cost" ? (tokens / 1e6) * price * 0.4 : tokens);
  const perGroup = (dim: string) =>
    GROUPS[dim]?.map((g) => {
      const daily = dayTotals.map((d) => value(d.tokens * g.w * (0.8 + r() * 0.4), g.price));
      return { key: g.key, label: g.label, value: daily.reduce((a, b) => a + b, 0), daily };
    }) ?? [];
  const breakdown = (dim: string) => {
    const rows = perGroup(dim);
    const total = rows.reduce((a, b) => a + b.value, 0);
    return rows.map((g) => ({ ...g, share: g.value / total }));
  };
  const main = perGroup(groupBy);
  const tokenTotal = dayTotals.reduce((a, d) => a + d.tokens, 0);
  const costTotal = (tokenTotal / 1e6) * 9 * 0.4;
  const kpi = (v: number, f: number) => ({ value: v, previous: v * f, deltaPct: (1 / f - 1) * 100 });
  const shift = (d: number) => dayAgo(d);
  return {
    range,
    groupBy,
    metric,
    from: shift(nDays - 1),
    to: shift(0),
    previousFrom: shift(2 * nDays - 1),
    previousTo: shift(nDays),
    kpis: { tokens: kpi(tokenTotal, 0.83), cost: kpi(costTotal, 0.9), sessions: kpi(nDays * 6, 0.8) },
    tokenParts: {
      input: tokenTotal * 0.12,
      output: tokenTotal * 0.88 * 0.2,
      cacheRead: tokenTotal * 6.4,
      cacheWrite: tokenTotal * 0.5,
    },
    groups: main.map(({ key, label }) => ({ key, label })),
    days: dayTotals.map((d, i) => ({
      date: d.date,
      partial: i === nDays - 1,
      total: main.reduce((a, g) => a + (g.daily[i] ?? 0), 0),
      values: main.map((g) => ({ key: g.key, value: g.daily[i] ?? 0 })),
    })),
    models: breakdown("model"),
    projects: breakdown("project"),
    hosts: breakdown("host"),
    unknownModels: [{ model: "local-llama-demo", source: "codex", tokens: 120_000 }],
    pricing: { verifiedAt: "2025-12-01" },
  };
}

// ---------- traces ----------

const TOOLS = ["Read", "Edit", "Bash", "Grep", "Write", "Task"];
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
const PROJECTS = ["/Users/demo/code/ledger-api", "/Users/demo/code/acme-web", "/home/demo/src/render-farm"];
const traceRng = rng(4242);
const pick = (xs: string[]): string => xs[Math.floor(traceRng() * xs.length)] ?? "";
type Trace = z.input<typeof TraceList>["traces"][number];
const allTraces = Array.from({ length: 80 }, (_, i): Trace => {
  const hostId = i % 3 === 2 ? "borealis" : "atlas";
  return {
    id: Array.from({ length: 16 }, () => Math.floor(traceRng() * 16).toString(16)).join(""),
    at: ago(i * 7 * MIN + 30_000),
    source: i % 9 === 8 ? "codex" : "claude",
    session: `session-${Math.floor(i / 6) + 1}`,
    project: hostId === "borealis" ? "/home/demo/src/render-farm" : pick(PROJECTS.slice(0, 2)),
    model: pick(MODELS),
    inputTokens: Math.floor(traceRng() * 4000),
    outputTokens: Math.floor(traceRng() * 2500),
    cacheReadTokens: Math.floor(traceRng() * 90_000),
    cacheWriteTokens: Math.floor(traceRng() * 6000),
    tools: Array.from({ length: Math.floor(traceRng() * 4) }, () => pick(TOOLS)),
    hostId,
    hostName: hostId,
  };
});

export function traces(q: URLSearchParams): z.input<typeof TraceList> {
  const text = q.get("q")?.toLowerCase();
  const rows = allTraces.filter(
    (t) =>
      (!q.get("host") || t.hostId === q.get("host")) &&
      (!q.get("project") || t.project === q.get("project")) &&
      (!q.get("model") || t.model === q.get("model")) &&
      (!q.get("tool") || t.tools.includes(q.get("tool") ?? "")) &&
      (!q.get("session") || t.session === q.get("session")) &&
      (!text || [t.project ?? "", t.model, t.session, ...t.tools].some((s) => s.toLowerCase().includes(text))),
  );
  const first = !q.get("before");
  return {
    traces: rows.slice(0, Number(q.get("limit") ?? 100)),
    nextBefore: null,
    ...(first
      ? {
          models: MODELS,
          projects: PROJECTS,
          tools: TOOLS,
          pipeline: workstations.map((h, i) => ({
            hostId: h,
            hostName: h,
            lastReportAt: ago(20_000),
            capturing: true,
            lastBatch: 12 + i * 5,
            lastDropped: 0,
            droppedTotal: i * 3,
            count24h: 310 - i * 120,
            tokens24h: 4_200_000 - i * 1_500_000,
            stored: 5200 - i * 1700,
            lastTraceAt: ago(4 * MIN),
          })),
        }
      : {}),
    retentionDays: 30,
  };
}

// ---------- actions, plans, audit, catalog ----------

export const actions: z.input<typeof ActionList> = {
  dryRun: true,
  actions: [
    {
      id: "proxmox.guest.reboot",
      name: "Reboot a guest",
      integration: "proxmox",
      available: true,
      unavailableReason: null,
      description: "Gracefully reboot a Proxmox guest by ID.",
      inputSchema: {
        type: "object",
        properties: { vmid: { type: "integer", minimum: 100, maximum: 999999, description: "Guest ID" } },
        required: ["vmid"],
      },
    },
    {
      id: "k8s.rollout.restart",
      name: "Restart a deployment",
      integration: "k3s",
      available: true,
      unavailableReason: null,
      description: "Rolling restart of a Kubernetes deployment.",
      inputSchema: {
        type: "object",
        properties: {
          namespace: { type: "string", default: "apps" },
          deployment: { type: "string", description: "Deployment name" },
        },
        required: ["namespace", "deployment"],
      },
    },
    {
      id: "tailscale.device.expire-key",
      name: "Expire a device key",
      integration: "tailscale",
      available: false,
      unavailableReason: "TAILSCALE_API_KEY is not set.",
      description: "Force a device to re-authenticate.",
      inputSchema: { type: "object", properties: { device: { type: "string" } }, required: ["device"] },
    },
  ],
};

const planStep = (id: string, description: string, path: string) => ({
  id,
  description,
  request: {
    kind: "http" as const,
    target: "proxmox" as const,
    method: "POST" as const,
    path,
    query: {},
    contentType: "json" as const,
  },
});
export const plans: { plans: z.input<typeof Plan>[] } = {
  plans: [
    {
      id: "5f0c2d1a-3b4e-4f60-8a71-92b3c4d5e6f7",
      actionId: "proxmox.guest.reboot",
      title: "Reboot ci-runner (104)",
      createdAt: ago(4 * MIN),
      expiresAt: ahead(26 * MIN),
      input: { vmid: 104 },
      confirm: "reboot 104",
      reclaim: null,
      warnings: ["The guest is running a CI job."],
      steps: [planStep("reboot", "POST reboot to guest 104", "/nodes/cirrus/qemu/104/status/reboot")],
      status: "planned",
      execution: null,
    },
    {
      id: "a8b7c6d5-e4f3-4a2b-9c1d-0e9f8a7b6c5d",
      actionId: "proxmox.guest.reboot",
      title: "Reboot wiki (102)",
      createdAt: ago(3 * HOUR),
      expiresAt: ago(2 * HOUR + 30 * MIN),
      input: { vmid: 102 },
      confirm: "reboot 102",
      reclaim: null,
      warnings: [],
      steps: [planStep("reboot", "POST reboot to guest 102", "/nodes/cirrus/lxc/102/status/reboot")],
      status: "succeeded",
      execution: {
        planId: "a8b7c6d5-e4f3-4a2b-9c1d-0e9f8a7b6c5d",
        dryRun: false,
        status: "succeeded",
        startedAt: ago(3 * HOUR - MIN),
        finishedAt: ago(3 * HOUR - 30_000),
        steps: [{ stepId: "reboot", status: "ok", startedAt: ago(3 * HOUR - MIN), finishedAt: ago(3 * HOUR - 30_000) }],
      },
    },
  ],
};

const IDS = z.object({
  vmid: z.number().optional(),
  vmids: z.array(z.number()).default([]),
  op: z.string().optional(),
  scope: z.enum(["app", "os"]).default("os"),
});
const VERB: Record<string, string> = {
  "guest.update": "Update",
  "proxmox.backup-now": "Back up",
  reboot: "Restart",
  shutdown: "Shut down",
  start: "Start",
};

/** What a hub in practice mode answers: a plan that can be looked through and started, and changes nothing. */
export function practisePlan(actionId: string, input: Record<string, unknown>): z.input<typeof Plan> {
  const { vmid, vmids, op, scope } = IDS.parse(input);
  const names = [...vmids, ...(vmid === undefined ? [] : [vmid])].map(
    (id) => proxmox.guests.find((g) => g.vmid === id)?.name ?? String(id),
  );
  const verb = VERB[op ?? actionId];
  const title = verb
    ? `${verb} ${names.join(", ")}`
    : (actions.actions.find((a) => a.id === actionId)?.name ?? actionId);
  const plan = {
    id: crypto.randomUUID(),
    actionId,
    title,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * MIN).toISOString(),
    input: z.json().parse(input),
    confirm: names.join(", ") || "practise",
    reclaim: null,
    warnings: [],
    steps:
      actionId === "guest.update"
        ? [...vmids].map((id, i) => ({
            id: `update-${id}`,
            description: `Snapshot ${names[i]}, then update it`,
            request: { kind: "executor" as const, spec: { kind: "guest.update" as const, vmid: id, scope } },
          }))
        : [planStep(op ?? (actionId === "proxmox.backup-now" ? "backup" : "change"), title, `/demo/${actionId}`)],
    status: "planned" as const,
    execution: null,
  };
  plans.plans.unshift(plan);
  return plan;
}

export function practise(id: string): z.input<typeof Plan>["execution"] {
  const plan = plans.plans.find((p) => p.id === id);
  if (!plan) return null;
  const at = new Date().toISOString();
  plan.status = "dry-run-complete";
  plan.execution = {
    planId: id,
    dryRun: true,
    status: "succeeded",
    startedAt: at,
    finishedAt: at,
    steps: plan.steps.map((s) => ({ stepId: s.id, status: "would-send", startedAt: at, finishedAt: at })),
  };
  return plan.execution;
}

const audit = (
  id: number,
  minAgo: number,
  kind: "plan" | "execute" | "enrol" | "update" | "pair" | "dismiss" | "print" | "scan" | "alerts",
  summary: string,
  planId: string | null = null,
) => ({
  id,
  at: ago(minAgo * MIN),
  actor: "demo@example.com",
  kind,
  planId,
  dryRun: kind === "execute" ? false : null,
  summary,
  payload: {},
});
export const auditList: z.input<typeof AuditList> = {
  entries: [
    audit(9, 4, "plan", "Planned: Reboot ci-runner (104)", "5f0c2d1a-3b4e-4f60-8a71-92b3c4d5e6f7"),
    audit(8, 180, "execute", "Executed: Reboot wiki (102)", "a8b7c6d5-e4f3-4a2b-9c1d-0e9f8a7b6c5d"),
    audit(7, 181, "plan", "Planned: Reboot wiki (102)", "a8b7c6d5-e4f3-4a2b-9c1d-0e9f8a7b6c5d"),
    audit(6, 1500, "print", "Printed invoice-2025-11.pdf"),
    audit(5, 2900, "pair", "Approved host dune"),
    audit(4, 4300, "update", "Requested daemon update on ember"),
    audit(3, 5800, "scan", "Scanned 3 pages to PDF"),
    audit(2, 7200, "alerts", "Sent a test alert"),
    audit(1, 11000, "dismiss", "Dismissed unmonitored device smart-plug-desk"),
  ],
};

export const catalog: z.input<typeof CatalogList> = {
  apps: [
    ["jellyfin", "Jellyfin", "Media system", 8096],
    ["paperless-ngx", "Paperless-ngx", "Document management", 8000],
    ["vaultwarden", "Vaultwarden", "Password manager", 8080],
    ["uptime-kuma", "Uptime Kuma", "Status monitoring", 3001],
    ["homepage", "Homepage", "Start page", 3000],
    ["miniflux", "Miniflux", "Feed reader", 8080],
    ["gitea", "Gitea", "Git hosting", 3000],
    ["grafana", "Grafana", "Dashboards", 3000],
  ].map(([slug, name, description, port]) => ({
    slug: String(slug),
    name: String(name),
    description: String(description),
    type: "ct",
    port: Number(port),
  })),
};

// ---------- print, scan, alerts, activity ----------

export const print: z.input<typeof PrintStatus> = {
  configured: true,
  queue: "inkjet-7000",
  printerOn: true,
  state: "printing",
  reasons: [],
  jobs: [
    {
      id: 57,
      title: "invoice-2025-12.pdf",
      sizeBytes: 184_220,
      owner: "demo",
      rank: "active",
      status: null,
      failed: false,
    },
  ],
};
export const printOptions: z.input<typeof PrintOptionList> = {
  options: [
    { key: "PageSize", label: "Media size", choices: ["A4", "Letter", "A5", "4x6in"], default: "A4" },
    { key: "MediaType", label: "Media type", choices: ["plain", "photo", "glossy"], default: "plain" },
    { key: "OutputMode", label: "Quality", choices: ["draft", "normal", "best"], default: "normal" },
  ],
};

type Caps = NonNullable<NonNullable<Extract<z.input<typeof ScanInfo>, { configured: true }>["capabilities"]>["platen"]>;
const caps: Caps = {
  colorModes: ["RGB24", "Grayscale8", "BlackAndWhite1"],
  resolutions: [150, 300, 600],
  formats: ["application/pdf", "image/jpeg"],
  intents: ["Document", "Photo", "TextAndGraphic"],
  maxWidth: 2550,
  maxHeight: 3507,
  minPageWidth: 16,
  minPageHeight: 16,
};
export const scanInfo: z.input<typeof ScanInfo> = {
  configured: true,
  reachable: true,
  state: "Idle",
  adfState: "ScannerAdfLoaded",
  scanning: false,
  capabilities: { platen: caps, adf: caps },
};
// Empty: scan files open via plain links to /api/scans/:id/file, which the fetch mock cannot serve on Pages.
export const scans: z.input<typeof ScanResult> = { scans: [] };

export const alerts: z.input<typeof AlertsStatus> = {
  configured: true,
  missing: [],
  service: "notify.mobile_app_demo",
  minSeverity: "warn",
  lastRunAt: ago(40_000),
  lastSentAt: ago(2 * HOUR),
  lastError: null,
  lastErrorAt: null,
};

const act = (
  kind: "thread" | "job" | "pr" | "ci",
  title: string,
  subtitle: string,
  agent: string,
  host: string,
  minAgo: number,
  href?: string,
) => ({
  kind,
  title,
  subtitle,
  agent,
  host,
  hostId: hostDetails[host] ? host : null,
  at: ago(minAgo * MIN),
  ...(href ? { href } : {}),
  failed: title.startsWith("CI failed"),
});
export const activity: z.input<typeof ActivityList> = {
  items: [
    act("thread", "Add CSV batch import", "ledger-api", "claude", "atlas", 8, projectAt("atlas", "ledger-api")),
    act("job", "pnpm test --filter web", "running for 5 min", "agent-heavy", "atlas", 5, "/queue?job=atlas%3A212"),
    act(
      "ci",
      "CI failed on acme/ledger-api",
      "main, run 311",
      "forge",
      "forge",
      70,
      "https://git.example.com/acme/ledger-api/actions/runs/311",
    ),
    act(
      "pr",
      "Invoice export button",
      "acme/acme-web #214",
      "demo",
      "forge",
      40,
      "https://git.example.com/acme/acme-web/pulls/214",
    ),
    act(
      "thread",
      "Batch frames per GPU",
      "render-farm",
      "claude",
      "borealis",
      22,
      projectAt("borealis", "render-farm"),
    ),
    act(
      "job",
      "cargo test --workspace",
      "running for 11 min",
      "agent-heavy",
      "borealis",
      11,
      "/queue?job=borealis%3A88",
    ),
  ],
};

export function projectActivity(days: number): z.input<typeof ProjectActivity> {
  const from = dayAgo(days - 1);
  const rows = projects.flatMap((p) => {
    const byDay = (p.git?.commitsByDay ?? []).filter((d) => d.date >= from);
    return byDay.length
      ? [
          {
            hostId: p.hostId,
            hostName: p.hostName,
            path: p.path,
            name: p.name,
            total: byDay.reduce((a, d) => a + d.count, 0),
            byDay,
          },
        ]
      : [];
  });
  const totals = new Map<string, number>();
  for (const d of rows.flatMap((r) => r.byDay)) totals.set(d.date, (totals.get(d.date) ?? 0) + d.count);
  return {
    days,
    from,
    to: dayAgo(0),
    totals: [...totals].toSorted().map(([date, count]) => ({ date, count })),
    projects: rows,
  };
}
