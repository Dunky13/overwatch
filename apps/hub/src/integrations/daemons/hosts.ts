import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, like, max, notInArray } from "drizzle-orm";
import { z } from "zod";
import {
  AgentConfigSample,
  AgentQueueSample,
  ContainersSample,
  ExecutorCatalogSample,
  GuestUpdatesSample,
  SecuritySample,
  HostInfo,
  HostRole,
  LlmThreadsSample,
  ProjectsSample,
  SkillsSample,
  SystemSample,
  TailscaleSample,
  TerminalSample,
  DaemonReport,
  volumeKey,
  type GenericSection,
  type HostDetail,
  type HostSummary,
} from "@overwatch/protocol";
import type { Db } from "../../db/client.ts";
import { readRow, readSnapshot } from "../store.ts";
import { daemonSections, hostTokens, hosts, ignoredVolumes, metricSamples } from "../../db/schema.ts";
import { Json, parseJson } from "../../json.ts";
import { compareSemver, targetFor, type ReleaseStore } from "../../releases.ts";
import { generateToken, hashToken, hashesEqual } from "./tokens.ts";
import { DAY_MS } from "../../attention.ts";
import { compareAgentConfig } from "../../configDrift.ts";

export const KNOWN_SECTIONS = Object.keys(DaemonReport.shape);
export const UPDATE_REQUEST_TTL_MS = 3600_000;
// A host is silent after 3 missed report intervals (its own `reportIntervalSec`, else the 15 s default).
export const DEFAULT_REPORT_INTERVAL_SEC = 15;
export const silentAfterMs = (reportIntervalSec: number | undefined): number =>
  3 * (reportIntervalSec ?? DEFAULT_REPORT_INTERVAL_SEC) * 1000;

export type HostRow = typeof hosts.$inferSelect;
const Roles = z.array(HostRole);

export function parseRoles(row: HostRow) {
  return parseJson(row.roles, Roles);
}

export function createHost(
  db: Db,
  input: { name: string; roles: z.infer<typeof Roles>; executor: boolean },
  now: Date,
): string {
  const id = randomUUID();
  db.insert(hosts)
    .values({ id, name: input.name, roles: JSON.stringify(input.roles), executor: input.executor, createdAt: now })
    .run();
  return id;
}

// Mints a fresh random token; only its SHA-256 hash is stored.
export function mintToken(db: Db, hostId: string, now: Date): string {
  const token = generateToken();
  db.insert(hostTokens)
    .values({ id: randomUUID(), hostId, tokenHash: hashToken(token), createdAt: now })
    .run();
  return token;
}

export class HostRulesError extends Error {}

// Community-scripts jobs only make sense on a Proxmox host.
export function assertExecutorAllowed(roles: z.infer<typeof Roles>, executor: boolean): void {
  if (executor && !roles.includes("pve"))
    throw new HostRulesError("executor can only be enabled on a host with the pve role");
}

export function updateHostSettings(
  db: Db,
  row: HostRow,
  patch: { roles?: z.infer<typeof Roles> | undefined; executor?: boolean | undefined },
): { roles: z.infer<typeof Roles>; executor: boolean } {
  const roles = patch.roles ?? parseRoles(row);
  // Dropping the pve role also drops the executor flag, so a stale flag cannot keep receiving jobs.
  const executor = patch.executor ?? (row.executor && roles.includes("pve"));
  assertExecutorAllowed(roles, executor);
  db.update(hosts)
    .set({ roles: JSON.stringify(roles), executor })
    .where(eq(hosts.id, row.id))
    .run();
  return { roles, executor };
}

export function enrolHost(db: Db, input: { name: string; roles: z.infer<typeof Roles>; executor: boolean }, now: Date) {
  const hostId = createHost(db, input, now);
  return { hostId, token: mintToken(db, hostId, now) };
}

// Returns the host for a bearer token, or null. Constant-time hash comparison.
export function authenticateToken(db: Db, token: string, now: Date): HostRow | null {
  const hash = hashToken(token);
  const row = db
    .select({ host: hosts, tokenId: hostTokens.id, tokenHash: hostTokens.tokenHash, revokedAt: hostTokens.revokedAt })
    .from(hostTokens)
    .innerJoin(hosts, eq(hosts.id, hostTokens.hostId))
    .where(eq(hostTokens.tokenHash, hash))
    .get();
  if (!row || row.revokedAt || !hashesEqual(row.tokenHash, hash)) return null;
  db.update(hostTokens).set({ lastUsedAt: now }).where(eq(hostTokens.id, row.tokenId)).run();
  return row.host;
}

export function readSection<T extends z.ZodType>(db: Db, hostId: string, name: string, schema: T): z.output<T> | null {
  const row = db
    .select()
    .from(daemonSections)
    .where(and(eq(daemonSections.hostId, hostId), eq(daemonSections.section, name)))
    .get();
  return row ? parseJson(row.data, schema) : null;
}

/**
 * A mounted macOS installer image: always full, never a problem.
 * shortcut: told by place and size, until the daemon reports read-only volumes.
 */
export const isDiskImage = (d: { mount: string; totalBytes: number }): boolean =>
  d.mount.startsWith("/Volumes/") && d.totalBytes < 5e9;

/** Mount points of this host that the owner chose to ignore. */
export function ignoredMounts(db: Db, hostId: string): Set<string> {
  const prefix = volumeKey.host(hostId, "");
  return new Set(
    db
      .select({ key: ignoredVolumes.key })
      .from(ignoredVolumes)
      .where(like(ignoredVolumes.key, `${prefix}%`))
      .all()
      .map((r) => r.key.slice(prefix.length)),
  );
}

export function allSections(db: Db, hostId: string) {
  const rows = new Map(
    db
      .select()
      .from(daemonSections)
      .where(eq(daemonSections.hostId, hostId))
      .all()
      .map((r) => [r.section, r]),
  );
  const sec = <T extends z.ZodType>(name: string, schema: T): z.output<T> | null => {
    const r = rows.get(name);
    return r ? parseJson(r.data, schema) : null;
  };
  // Ignored disks leave `system` here, so summaries, alerts and pages never count them.
  const system = sec("system", SystemSample);
  const ignored = system?.ok ? ignoredMounts(db, hostId) : new Set<string>();
  return {
    host: sec("host", HostInfo),
    system: system?.ok ? { ...system, disks: system.disks.filter((d) => !ignored.has(d.mount)) } : system,
    ignoredDisks: system?.ok ? system.disks.filter((d) => ignored.has(d.mount)) : [],
    projects: sec("projects", ProjectsSample),
    agentQueue: sec("agentQueue", AgentQueueSample),
    llmThreads: sec("llmThreads", LlmThreadsSample),
    skills: sec("skills", SkillsSample),
    agentConfig: sec("agentConfig", AgentConfigSample),
    terminals: sec("terminals", TerminalSample),
    tailscale: sec("tailscale", TailscaleSample),
    containers: sec("containers", ContainersSample),
    executorCatalog: sec("executorCatalog", ExecutorCatalogSample),
    guestUpdates: sec("guestUpdates", GuestUpdatesSample),
    security: sec("security", SecuritySample),
  };
}

export const emptySections = (): ReturnType<typeof allSections> => ({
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
});

export function toSummary(
  row: HostRow,
  sections: ReturnType<typeof allSections>,
  now: Date,
  releases?: Pick<ReleaseStore, "latestFor">,
  peaks?: HostSummary["peaks"],
  asleep: ReadonlySet<string> = new Set(),
): HostSummary {
  const sys = sections.system?.ok ? sections.system : null;
  const gpu = gpuSummary(sys?.gpus);
  const fullest = (sys?.disks ?? [])
    .filter((d) => d.totalBytes > 0 && !isDiskImage(d))
    .map((d) => ({ mount: d.mount, percent: (d.usedBytes / d.totalBytes) * 100 }))
    .toSorted((a, b) => b.percent - a.percent)[0];
  const info = sections.host;
  const latest = info && releases ? releases.latestFor(targetFor(info.os, info.arch)) : null;
  const version = info?.daemonVersion ?? null;
  const requested =
    row.updateRequestedFrom !== null &&
    row.updateRequestedAt !== null &&
    now.getTime() - row.updateRequestedAt.getTime() < UPDATE_REQUEST_TTL_MS &&
    row.updateRequestedFrom === version;
  const online =
    row.lastSeenAt !== null &&
    now.getTime() - row.lastSeenAt.getTime() < silentAfterMs(sections.host?.reportIntervalSec);
  return {
    id: row.id,
    name: row.name,
    daemonVersion: version,
    latestDaemonVersion: latest,
    outdated:
      version !== null && latest !== null && /^\d+\.\d+\.\d+$/.test(version) && compareSemver(latest, version) > 0,
    updateRequested: requested,
    roles: parseRoles(row),
    executor: row.executor,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    online,
    asleep: !online && [row.name, sections.host?.hostname].some((n) => n !== undefined && asleep.has(shortName(n))),
    info: sections.host,
    cpuPercent: sys?.cpuPercent ?? null,
    memUsedBytes: sys?.memUsedBytes ?? null,
    memTotalBytes: sections.host?.memTotalBytes ?? null,
    diskMaxPercent: fullest?.percent ?? null,
    diskMaxMount: fullest?.mount ?? null,
    gpuPercent: gpu.util,
    gpuMemPercent: gpu.mem,
    peaks: peaks ?? { cpu: null, mem: null, gpu: null },
    piThrottled: sys?.piThrottled ?? null,
  };
}

export const shortName = (s: string) => s.toLowerCase().split(".")[0] ?? "";

const CLUSTER_FRESH_MS = 10 * 60_000;

/**
 * Nodes the cluster took out of service and that are off now. An upgrade does the same for a moment, and a node that breaks in
 * one is trouble; so is anything while the cluster gives no current answer.
 */
function asleepNodes(db: Db, now: Date): ReadonlySet<string> {
  const row = readRow(db, "k3s");
  if (row?.status !== "ok" || !row.lastPollAt || now.getTime() - row.lastPollAt.getTime() > CLUSTER_FRESH_MS)
    return new Set();
  const snap = readSnapshot(db, "k3s");
  if (snap?.id !== "k3s") return new Set();
  const upgrading = new Set((snap.data.upgradePlans ?? []).flatMap((p) => p.applying));
  return new Set(
    snap.data.nodes.filter((n) => n.cordoned && !n.ready && !upgrading.has(n.name)).map((n) => shortName(n.name)),
  );
}

export function listHosts(
  db: Db,
  now: Date,
  releases?: Pick<ReleaseStore, "latestFor">,
  // Only views that draw the peak ticks ask for them: the query scans a day of samples.
  opts: { peaks?: boolean } = {},
): { row: HostRow; sections: ReturnType<typeof allSections>; summary: HostSummary }[] {
  const peaks = opts.peaks ? peaks24h(db, now) : new Map<string, HostSummary["peaks"]>();
  const asleep = asleepNodes(db, now);
  return db
    .select()
    .from(hosts)
    .orderBy(hosts.name)
    .all()
    .map((row) => {
      const sections = allSections(db, row.id);
      return { row, sections, summary: toSummary(row, sections, now, releases, peaks.get(row.id), asleep) };
    });
}

const PEAK_SERIES = ["host.cpu", "host.mem", "host.gpu"];

/** Highest CPU, memory and GPU value per host in the last 24 hours, from raw samples (kept 48 h). */
function peaks24h(db: Db, now: Date, hostIds?: string[]): Map<string, HostSummary["peaks"]> {
  const rows = db
    .select({ scope: metricSamples.scope, series: metricSamples.series, peak: max(metricSamples.value) })
    .from(metricSamples)
    .where(
      and(
        inArray(metricSamples.series, PEAK_SERIES),
        gte(metricSamples.ts, now.getTime() - DAY_MS),
        hostIds ? inArray(metricSamples.scope, hostIds) : undefined,
      ),
    )
    .groupBy(metricSamples.scope, metricSamples.series)
    .all();
  const out = new Map<string, HostSummary["peaks"]>();
  for (const r of rows) {
    const key =
      r.series === "host.cpu" ? "cpu" : r.series === "host.mem" ? "mem" : r.series === "host.gpu" ? "gpu" : null;
    if (!key) continue;
    const p = out.get(r.scope) ?? { cpu: null, mem: null, gpu: null };
    out.set(r.scope, { ...p, [key]: r.peak });
  }
  return out;
}

type Gpus = Extract<z.infer<typeof SystemSample>, { ok: true }>["gpus"];
/** Busiest GPU's utilisation, fullest GPU memory where a total is known (not Apple Silicon), hottest GPU. */
export function gpuSummary(gpus: Gpus | undefined): { util: number | null; mem: number | null; temp: number | null } {
  const utils = (gpus ?? []).flatMap((g) => (g.utilPercent === null ? [] : [g.utilPercent]));
  const mems = (gpus ?? []).flatMap((g) =>
    g.memUsedBytes !== null && g.memTotalBytes ? [(g.memUsedBytes / g.memTotalBytes) * 100] : [],
  );
  const temps = (gpus ?? []).flatMap((g) => (g.tempC === null ? [] : [g.tempC]));
  const top = (xs: number[]) => (xs.length > 0 ? Math.max(...xs) : null);
  return { util: top(utils), mem: top(mems), temp: top(temps) };
}

/** Only what the config comparison reads, so one host page does not parse every section of every host. */
export function configPeers(db: Db) {
  return db
    .select()
    .from(hosts)
    .all()
    .map((row) => ({
      summary: { id: row.id, name: row.name, roles: parseRoles(row) },
      sections: {
        host: readSection(db, row.id, "host", HostInfo),
        agentConfig: readSection(db, row.id, "agentConfig", AgentConfigSample),
        skills: readSection(db, row.id, "skills", SkillsSample),
      },
    }));
}

export function genericSections(db: Db, hostId: string): GenericSection[] {
  return db
    .select()
    .from(daemonSections)
    .where(and(eq(daemonSections.hostId, hostId), notInArray(daemonSections.section, KNOWN_SECTIONS)))
    .all()
    .map((r) => ({ name: r.section, data: parseJson(r.data, Json), reportedAt: r.reportedAt.toISOString() }));
}

export function hostDetail(
  db: Db,
  id: string,
  now: Date,
  releases?: Pick<ReleaseStore, "latestFor">,
): HostDetail | null {
  const row = db.select().from(hosts).where(eq(hosts.id, id)).get();
  if (!row) return null;
  const s = allSections(db, id);
  return {
    host: toSummary(row, s, now, releases, peaks24h(db, now, [row.id]).get(row.id), asleepNodes(db, now)),
    genericSections: genericSections(db, id),
    system: s.system,
    ignoredDisks: s.ignoredDisks,
    projects: s.projects,
    agentQueue: s.agentQueue,
    llmThreads: s.llmThreads,
    skills: s.skills,
    agentConfig: s.agentConfig,
    agentConfigView: compareAgentConfig(configPeers(db)).get(id) ?? null,
    terminals: s.terminals,
    tailscale: s.tailscale,
    containers: s.containers,
    executorCatalog: s.executorCatalog,
  };
}
