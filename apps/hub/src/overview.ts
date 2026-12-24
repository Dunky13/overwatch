import type { Lane } from "./env.ts";
import { homelabHealth } from "./homelab.ts";
import { and, eq, gte, lte } from "drizzle-orm";
import {
  agentStateBucket,
  IntegrationSnapshot,
  type IntegrationStatus,
  type Overview,
  volumeKey,
  type ProjectFlag,
  type ProjectView,
  repoPath,
} from "@overwatch/protocol";
import { computeAttention, DAY_MS, unpackSnapshots } from "./attention.ts";
import type { Db } from "./db/client.ts";
import { ignoredVolumes, metricSamples } from "./db/schema.ts";
import type { ReleaseStore } from "./releases.ts";
import { listPending } from "./pairing.ts";
import { piUpdates } from "./piUpdates.ts";
import { listHosts } from "./integrations/daemons/hosts.ts";
import { readRow, readSnapshot, rowToStatus } from "./integrations/store.ts";
import type { IntegrationRuntime } from "./integrations/types.ts";

export function integrationStatuses(db: Db, runtimes: IntegrationRuntime[]): IntegrationStatus[] {
  return runtimes.map((r) =>
    rowToStatus(readRow(db, r.id), { id: r.id, name: r.name, pollIntervalSec: r.pollIntervalSec }),
  );
}

export function allSnapshots(db: Db, runtimes: IntegrationRuntime[]): IntegrationSnapshot[] {
  return runtimes.flatMap((r) => {
    const s = readSnapshot(db, r.id);
    return s ? [s] : [];
  });
}

function guestsRunningYesterday(db: Db, now: Date): Set<number> {
  const rows = db
    .selectDistinct({ scope: metricSamples.scope })
    .from(metricSamples)
    .where(
      and(
        eq(metricSamples.series, "proxmox.guest.running"),
        eq(metricSamples.value, 1),
        gte(metricSamples.ts, now.getTime() - 26 * 3600_000),
        lte(metricSamples.ts, now.getTime() - 22 * 3600_000),
      ),
    )
    .all();
  return new Set(rows.map((r) => Number(r.scope)).filter(Number.isInteger));
}

const STALE_MS = 90 * DAY_MS;
const repoKey = (p: ProjectView) => `${p.hostId}:${repoPath(p)}`;

export function projectFlags(
  p: ProjectView | { kind: "git" | "plain"; lastModified: string; git: ProjectView["git"] },
  now: Date,
): ProjectFlag[] {
  const flags: ProjectFlag[] = [];
  if (p.kind === "plain") flags.push("plain");
  const g = p.git;
  if (g && g.staged + g.modified + g.untracked > 0) flags.push("dirty");
  if (g && (g.unpushedBranches.length > 0 || g.ahead > 0)) flags.push("unpushed");
  if (g && g.remotes.length === 0 && g.head !== null) flags.push("no-remote");
  const last = Date.parse(g?.lastCommitAt ?? p.lastModified);
  if (now.getTime() - last > STALE_MS) flags.push("stale");
  return flags;
}

export function allProjects(db: Db, now: Date): ProjectView[] {
  return listHosts(db, now).flatMap(({ summary, sections }) =>
    sections.projects?.ok
      ? sections.projects.projects.map((p) => ({
          ...p,
          hostId: summary.id,
          hostName: summary.name,
          flags: projectFlags(p, now),
        }))
      : [],
  );
}

export function buildOverview(
  db: Db,
  runtimes: IntegrationRuntime[],
  now: Date,
  dryRun: boolean,
  lanes: readonly Lane[],
  releases?: Pick<ReleaseStore, "latestFor">,
): Overview {
  const hosts = listHosts(db, now, releases);
  const snapshots = allSnapshots(db, runtimes);
  const ignored = new Set(
    db
      .select({ key: ignoredVolumes.key })
      .from(ignoredVolumes)
      .all()
      .map((r) => r.key),
  );
  const statuses = integrationStatuses(db, runtimes);
  const attention = computeAttention({
    now,
    snapshots,
    statuses,
    hosts: hosts.map(({ summary, sections }) => ({ summary, sections })),
    guestsRunningYesterday: guestsRunningYesterday(db, now),
    ignoredVolumes: ignored,
    homelab: homelabHealth(db, unpackSnapshots(snapshots), hosts, lanes),
    piUpdates: piUpdates(db, hosts),
    pairings: listPending(db, now).map((p) => ({ id: p.id, hostname: p.hostname, code: p.code })),
  });
  const projects = allProjects(db, now);
  const { proxmox: pve, k3s: k, forges: forgeData } = unpackSnapshots(snapshots);
  const forges = forgeData?.forges ?? [];
  const jobs = hosts.flatMap((h) => (h.sections.agentQueue?.ok ? h.sections.agentQueue.jobs : []));
  const guests = pve?.guests.filter((g) => !g.template) ?? [];
  const disks = [
    ...hosts.flatMap(({ summary: h }) =>
      h.diskMaxPercent === null ? [] : [{ name: `${h.name}: ${h.diskMaxMount ?? "?"}`, percent: h.diskMaxPercent }],
    ),
    ...(pve?.storage ?? []).flatMap((d) =>
      d.total > 0 && !ignored.has(volumeKey.pve(d.node, d.storage))
        ? [{ name: `${d.storage} on ${d.node}`, percent: (d.used / d.total) * 100 }]
        : [],
    ),
  ];
  return {
    generatedAt: now.toISOString(),
    attention,
    summary: {
      hostsTotal: hosts.length,
      hostsOnline: hosts.filter((h) => h.summary.online).length,
      hostsAsleep: hosts.filter((h) => h.summary.asleep).length,
      fullestDisk: disks.toSorted((a, b) => b.percent - a.percent)[0] ?? null,
      // Per repository: worktrees are checkouts of one project.
      projectsTotal: new Set(projects.map(repoKey)).size,
      projectsDirty: new Set(projects.filter((p) => p.flags.includes("dirty")).map(repoKey)).size,
      guestsRunning: guests.filter((g) => g.status === "running").length,
      guestsTotal: guests.length,
      podsNotReady: k?.notReadyPods.length ?? 0,
      openPrs: forges.reduce((a, f) => a + f.repos.reduce((b, r) => b + r.openPrs, 0), 0),
      failingCi: forges.reduce((a, f) => a + f.repos.filter((r) => r.defaultBranchCi === "failure").length, 0),
      queueRunning: jobs.filter((j) => j.kind !== "lease" && j.state === "running").length,
      queueWaiting: jobs.filter((j) => j.kind !== "lease" && agentStateBucket(j.state) === "waiting").length,
    },
    integrations: statuses,
    dryRun,
  };
}
