import { and, eq, gte, sql } from "drizzle-orm";
import { agentStateBucket, repoPath, type DaemonReport } from "@overwatch/protocol";
import type { Db } from "../../db/client.ts";
import {
  daemonSections,
  hosts,
  llmTraceHosts,
  llmTraces,
  llmUsageDaily,
  projectCommitDays,
  skillUsageDaily,
} from "../../db/schema.ts";
import { writeSamples, type Sample } from "../../metrics.ts";
import { SystemSample } from "@overwatch/protocol";
import { gpuSummary, ignoredMounts, isDiskImage, KNOWN_SECTIONS, readSection, UPDATE_REQUEST_TTL_MS } from "./hosts.ts";
import { Json } from "../../json.ts";
import { DAY_MS } from "../../attention.ts";
import { localDate } from "../../usage.ts";
import { z } from "zod";

// Days of commit history the daemon resends (`git log --since=90.days`), minus the partial oldest day.
const COMMIT_WINDOW_DAYS = 89;

type Net = { rx: number; tx: number };
const netTotals = (ifaces: { iface: string; rxBytesTotal: number; txBytesTotal: number }[]): Net =>
  ifaces
    .filter((i) => !i.iface.startsWith("lo"))
    .reduce((a, i) => ({ rx: a.rx + i.rxBytesTotal, tx: a.tx + i.txBytesTotal }), { rx: 0, tx: 0 });

// Pure: report (+ previous system sample for rate calculation) -> metric samples.
export function deriveMetrics(
  hostId: string,
  report: DaemonReport,
  nowMs: number,
  prev: { atMs: number; net: Net } | null,
  ignored: ReadonlySet<string> = new Set(),
): Sample[] {
  const out: Sample[] = [];
  const add = (series: string, scope: string, value: number, ts = nowMs) => {
    if (Number.isFinite(value)) out.push({ series, scope, ts, value });
  };
  const sys = report.system;
  if (sys?.ok) {
    add("host.cpu", hostId, sys.cpuPercent);
    if (report.host.memTotalBytes > 0) add("host.mem", hostId, (sys.memUsedBytes / report.host.memTotalBytes) * 100);
    add("host.load1", hostId, sys.load[0]);
    const disks = sys.disks
      .filter((d) => d.totalBytes > 0 && !ignored.has(d.mount) && !isDiskImage(d))
      .map((d) => (d.usedBytes / d.totalBytes) * 100);
    if (disks.length > 0) add("host.disk.max", hostId, Math.max(...disks));
    const gpu = gpuSummary(sys.gpus);
    if (gpu.util !== null) add("host.gpu", hostId, gpu.util);
    if (gpu.mem !== null) add("host.gpu.mem", hostId, gpu.mem);
    if (gpu.temp !== null) add("host.gpu.temp", hostId, gpu.temp);
    const temps = sys.temperaturesC.map((t) => t.celsius);
    if (temps.length > 0) add("host.temp.max", hostId, Math.max(...temps));
    const net = netTotals(sys.net);
    if (prev && nowMs > prev.atMs && net.rx >= prev.net.rx && net.tx >= prev.net.tx) {
      const secs = (nowMs - prev.atMs) / 1000;
      add("host.net.rx", hostId, (net.rx - prev.net.rx) / secs);
      add("host.net.tx", hostId, (net.tx - prev.net.tx) / secs);
    }
  }
  if (report.projects?.ok) {
    const git = report.projects.projects.filter((p) => p.git);
    add("projects.total", hostId, report.projects.projects.length);
    add(
      "projects.dirty",
      hostId,
      git.filter((p) => p.git && p.git.staged + p.git.modified + p.git.untracked > 0).length,
    );
  }
  if (report.agentQueue?.ok) {
    const jobs = report.agentQueue.jobs;
    add("agent.queue.running", hostId, jobs.filter((j) => j.kind !== "lease" && j.state === "running").length);
    add(
      "agent.queue.waiting",
      hostId,
      jobs.filter((j) => j.kind !== "lease" && agentStateBucket(j.state) === "waiting").length,
    );
    for (const j of jobs) {
      if (j.startedAt && j.submittedAt)
        add(
          "agent.job.wait",
          `${hostId}:${j.id}`,
          (Date.parse(j.startedAt) - Date.parse(j.submittedAt)) / 1000,
          Date.parse(j.startedAt),
        );
      if (j.finishedAt && j.peakMemoryBytes !== null)
        add("agent.job.peakmem", `${hostId}:${j.id}`, j.peakMemoryBytes, Date.parse(j.finishedAt));
    }
  }
  if (report.llmThreads?.ok) {
    for (const c of report.llmThreads.counts) {
      add("llm.threads.active24h", `${hostId}:${c.source}`, c.active24h);
      add("llm.threads.total", `${hostId}:${c.source}`, c.total);
    }
  }
  if (report.skills?.ok) add("skills.count", hostId, report.skills.skills.length);
  if (report.containers?.ok)
    add("containers.running", hostId, report.containers.containers.filter((c) => c.state === "running").length);
  return out;
}

export const GENERIC_NAME = /^[a-z][a-zA-Z0-9]{1,40}$/;
export const GENERIC_MAX_BYTES = 256 * 1024;
export const GENERIC_MAX_COUNT = 16;
const GenericObject = z.record(z.string(), Json);

// Unknown top-level report keys become generic sections; violations are skipped with a reason, never fatal.
export function extractGeneric(report: Record<string, unknown>): {
  sections: { name: string; json: string }[];
  skipped: string[];
} {
  const sections: { name: string; json: string }[] = [];
  const skipped: string[] = [];
  for (const [name, value] of Object.entries(report)) {
    if (KNOWN_SECTIONS.includes(name)) continue;
    if (!GENERIC_NAME.test(name)) skipped.push(`${name}: invalid section name`);
    else if (sections.length >= GENERIC_MAX_COUNT)
      skipped.push(`${name}: more than ${GENERIC_MAX_COUNT} generic sections`);
    else {
      const obj = GenericObject.safeParse(value);
      const json = obj.success ? JSON.stringify(obj.data) : "";
      if (!obj.success) skipped.push(`${name}: not a JSON object`);
      else if (json.length > GENERIC_MAX_BYTES) skipped.push(`${name}: larger than ${GENERIC_MAX_BYTES} bytes`);
      else sections.push({ name, json });
    }
  }
  return { sections, skipped };
}

export function ingestReport(
  db: Db,
  hostId: string,
  report: DaemonReport & Record<string, unknown>,
  now: Date,
  log: (msg: string) => void = () => {},
): void {
  const nowMs = now.getTime();
  const prevRow = db
    .select()
    .from(daemonSections)
    .where(and(eq(daemonSections.hostId, hostId), eq(daemonSections.section, "system")))
    .get();
  const prevSys = readSection(db, hostId, "system", SystemSample);
  const prev = prevRow && prevSys?.ok ? { atMs: prevRow.receivedAt.getTime(), net: netTotals(prevSys.net) } : null;

  const parts = [
    ["host", report.host],
    ["system", report.system],
    ["projects", report.projects],
    ["agentQueue", report.agentQueue],
    ["llmThreads", report.llmThreads],
    ["skills", report.skills],
    ["agentConfig", report.agentConfig],
    ["terminals", report.terminals],
    ["tailscale", report.tailscale],
    ["containers", report.containers],
    ["executorCatalog", report.executorCatalog],
    ["guestUpdates", report.guestUpdates],
    ["security", report.security],
    ["osUpdates", report.osUpdates],
  ] as const;
  const reportedAt = new Date(Date.parse(report.sentAt));
  const generic = extractGeneric(report);
  for (const reason of generic.skipped) log(`host ${hostId}: skipped generic section ${reason}`);

  db.transaction((tx) => {
    for (const [section, value] of parts) {
      if (value === undefined) continue;
      const row = { hostId, section, data: JSON.stringify(value), reportedAt, receivedAt: now };
      tx.insert(daemonSections)
        .values(row)
        .onConflictDoUpdate({ target: [daemonSections.hostId, daemonSections.section], set: row })
        .run();
    }
    for (const g of generic.sections) {
      const row = { hostId, section: g.name, data: g.json, reportedAt, receivedAt: now };
      tx.insert(daemonSections)
        .values(row)
        .onConflictDoUpdate({ target: [daemonSections.hostId, daemonSections.section], set: row })
        .run();
    }
    if (report.projects?.ok) {
      // Worktrees share their repository's log: count it once, under the main checkout.
      const repos = [...new Set(report.projects.projects.map(repoPath))];
      // The daemon resends every day of its window, so the window is replaced: this drops per-worktree rows
      // from older hubs, removed worktrees and repositories, and days whose commits went away. An empty scan
      // (roots unavailable) keeps the old rows rather than blanking the heatmap.
      if (repos.length > 0) {
        tx.delete(projectCommitDays)
          .where(
            and(
              eq(projectCommitDays.hostId, hostId),
              gte(projectCommitDays.date, localDate(new Date(now.getTime() - (COMMIT_WINDOW_DAYS - 1) * DAY_MS))),
            ),
          )
          .run();
      }
      const seen = new Set<string>();
      for (const p of report.projects.projects) {
        const repo = repoPath(p);
        if (seen.has(repo)) continue;
        seen.add(repo);
        for (const d of p.git?.commitsByDay ?? []) {
          const row = { hostId, path: repo, date: d.date, count: d.count };
          // Absolute daily counts from the daemon: the latest report replaces the day.
          tx.insert(projectCommitDays)
            .values(row)
            .onConflictDoUpdate({
              target: [projectCommitDays.hostId, projectCommitDays.path, projectCommitDays.date],
              set: { count: d.count },
            })
            .run();
        }
      }
    }
    if (report.llmUsage?.ok) {
      for (const d of report.llmUsage.days) {
        const row = {
          hostId,
          date: d.date,
          source: d.source,
          model: d.model,
          project: d.project ?? "",
          inputTokens: d.inputTokens,
          outputTokens: d.outputTokens,
          cacheReadTokens: d.cacheReadTokens,
          cacheWriteTokens: d.cacheWriteTokens,
          sessions: d.sessions,
        };
        // The daemon sends absolute per-day totals, so the latest report replaces the stored day.
        tx.insert(llmUsageDaily)
          .values(row)
          .onConflictDoUpdate({
            target: [
              llmUsageDaily.hostId,
              llmUsageDaily.date,
              llmUsageDaily.source,
              llmUsageDaily.model,
              llmUsageDaily.project,
            ],
            set: row,
          })
          .run();
      }
    }
    if (report.llmUsage?.ok && report.llmUsage.traces !== undefined) {
      const batch = report.llmUsage.traces;
      // The daemon resends until a report is accepted, and re-reads after a restart: a known id only takes a longer
      // tool list (later tool calls of the same response arrive on later transcript lines).
      for (const t of batch)
        tx.insert(llmTraces)
          .values({
            hostId,
            id: t.id,
            at: new Date(Date.parse(t.at)),
            source: t.source,
            session: t.session,
            project: t.project,
            model: t.model,
            inputTokens: t.inputTokens,
            outputTokens: t.outputTokens,
            cacheReadTokens: t.cacheReadTokens,
            cacheWriteTokens: t.cacheWriteTokens,
            tools: JSON.stringify(t.tools),
          })
          .onConflictDoUpdate({
            target: [llmTraces.hostId, llmTraces.id],
            set: { tools: sql`excluded.tools` },
            setWhere: sql`json_array_length(excluded.tools) > json_array_length(${llmTraces.tools})`,
          })
          .run();
      // Cumulative per daemon run: within the same run count the increase, after a restart all of it.
      const dropped = report.llmUsage.tracesDropped ?? 0;
      const run = report.llmUsage.tracesRun ?? null;
      const prevHost = tx.select().from(llmTraceHosts).where(eq(llmTraceHosts.hostId, hostId)).get();
      const sameRun = prevHost !== undefined && prevHost.lastRun === run && dropped >= prevHost.lastDropped;
      const row = {
        hostId,
        lastReportAt: now,
        lastBatch: batch.length,
        lastDropped: dropped,
        droppedTotal: (prevHost?.droppedTotal ?? 0) + (sameRun ? dropped - prevHost.lastDropped : dropped),
        lastRun: run,
      };
      tx.insert(llmTraceHosts).values(row).onConflictDoUpdate({ target: llmTraceHosts.hostId, set: row }).run();
    }
    if (report.llmUsage?.ok && report.llmUsage.skills) {
      // Absolute counts for the daemon's window: replace the window, so counts that went away go too.
      const from = localDate(new Date(now.getTime() - (report.llmUsage.windowDays - 1) * DAY_MS));
      tx.delete(skillUsageDaily)
        .where(and(eq(skillUsageDaily.hostId, hostId), gte(skillUsageDaily.date, from)))
        .run();
      for (const s of report.llmUsage.skills)
        tx.insert(skillUsageDaily)
          .values({ hostId, date: s.date, skill: s.skill, count: s.count })
          .onConflictDoUpdate({
            target: [skillUsageDaily.hostId, skillUsageDaily.date, skillUsageDaily.skill],
            set: { count: s.count },
          })
          .run();
    }
    tx.update(hosts).set({ lastSeenAt: now }).where(eq(hosts.id, hostId)).run();
    const h = tx.select().from(hosts).where(eq(hosts.id, hostId)).get();
    // "Update now" is one-shot: done once the host reports another version (or after the TTL).
    if (
      h?.updateRequestedFrom &&
      (h.updateRequestedFrom !== report.host.daemonVersion ||
        !h.updateRequestedAt ||
        now.getTime() - h.updateRequestedAt.getTime() > UPDATE_REQUEST_TTL_MS)
    ) {
      tx.update(hosts).set({ updateRequestedFrom: null, updateRequestedAt: null }).where(eq(hosts.id, hostId)).run();
    }
  });
  writeSamples(db, deriveMetrics(hostId, report, nowMs, prev, ignoredMounts(db, hostId)), nowMs);
}
