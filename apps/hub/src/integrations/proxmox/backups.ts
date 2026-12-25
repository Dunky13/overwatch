import { z } from "zod";
import { BACKUP_STALE_DAYS, type ProxmoxSnapshot } from "@overwatch/protocol";
import type { HttpClient } from "../../http.ts";

type Backups = NonNullable<z.infer<typeof ProxmoxSnapshot>["backups"]>;
const data = <S extends z.ZodType>(s: S) => z.object({ data: s });
const iso = (epochSec: number) => new Date(epochSec * 1000).toISOString();
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
// vzdump ends with "WARNINGS: N" when the archive was written but something was logged; that is still a backup.
export const succeeded = (status: string | undefined) => status !== undefined && /^(OK|WARNINGS: \d+)$/.test(status);

const Job = z.looseObject({
  id: z.string(),
  // Absent means enabled.
  enabled: z.coerce.number().optional(),
  schedule: z.string().optional(),
  storage: z.string().optional(),
  "next-run": z.number().optional(),
  // These pick the guests, instead of a list.
  all: z.union([z.boolean(), z.coerce.number()]).optional(),
  pool: z.string().optional(),
  node: z.string().optional(),
});
// included_volumes resolves every selection mode (vmid list, all, exclude, pool) to the guests a job backs up.
export const Included = data(
  z.looseObject({ children: z.array(z.looseObject({ id: z.coerce.number().int() })).default([]) }),
);
export const VzdumpTask = z.looseObject({
  upid: z.string(),
  // The vmid for a single-guest backup, "" for a job run that covers several guests.
  id: z.string().default(""),
  starttime: z.number(),
  endtime: z.number().optional(),
  status: z.string().optional(),
});
const TaskLog = data(z.array(z.looseObject({ t: z.string() })));

export type GuestResult = { vmid: number; ok: boolean };
// streamed: the archive went to another program (`vzdump --stdout`), so Proxmox kept nothing to restore from.
export type LogSummary = { storage: string | null; results: GuestResult[]; streamed?: boolean };
type Summary = { lastOkAt: string | null; lastOkStorage: string | null; lastAttempt: { at: string; ok: boolean } };

/** Storage and per-guest results of a vzdump log. A guest without a Finished or failed line was not reached. */
export function parseVzdumpLog(lines: string[]): LogSummary {
  const out = new Map<number, boolean>();
  let storage: string | null = null;
  let streamed = false;
  for (const t of lines) {
    if (t.includes("sending archive to stdout")) streamed = true;
    const start = /starting new backup job: vzdump .*--storage (\S+)/.exec(t);
    if (start?.[1]) storage = start[1];
    const done = /Finished Backup of VM (\d+)/.exec(t);
    if (done) out.set(Number(done[1]), true);
    const failed = /ERROR: Backup of VM (\d+) failed/.exec(t);
    if (failed) out.set(Number(failed[1]), false);
  }
  return { storage, results: [...out].map(([vmid, ok]) => ({ vmid, ok })), ...(streamed ? { streamed } : {}) };
}

/** Newest successful backup (and its storage) and newest attempt per guest, whatever order the tasks come in. */
export function summariseGuests(tasks: { endtime: number; log: LogSummary }[]): Map<number, Summary> {
  const out = new Map<number, Summary>();
  for (const t of tasks.toSorted((a, b) => a.endtime - b.endtime)) {
    for (const r of t.log.results) {
      const prev = out.get(r.vmid);
      out.set(r.vmid, {
        lastOkAt: r.ok ? iso(t.endtime) : (prev?.lastOkAt ?? null),
        lastOkStorage: r.ok ? t.log.storage : (prev?.lastOkStorage ?? null),
        lastAttempt: { at: iso(t.endtime), ok: r.ok },
      });
    }
  }
  return out;
}

/** Finished task logs never change: kept per hub process, oldest entry evicted first. */
export type LogCache = Map<string, LogSummary>;
const defaultCache: LogCache = new Map();
const LOG_CACHE_MAX = 2000;
const LOG_CONCURRENCY = 4;

const WEEK_SEC = BACKUP_STALE_DAYS * 86_400;

type Task = z.infer<typeof VzdumpTask> & { node: string; endtime: number };

/** A single-guest task whose log has no result line (it failed before starting) still answers by its status. */
function withOwnResult(t: Task, log: LogSummary): LogSummary {
  const vmid = /^\d+$/.test(t.id) ? Number(t.id) : null;
  if (vmid === null || log.results.some((r) => r.vmid === vmid)) return log;
  return { ...log, results: [...log.results, { vmid, ok: succeeded(t.status) }] };
}

/** Reads uncached logs; returns the nodes with a log that could not be read. */
async function readLogs(client: HttpClient, tasks: Task[], cache: LogCache, errors: string[]): Promise<Set<string>> {
  const missing = tasks.filter((t) => !cache.has(t.upid));
  const failedNodes = new Set<string>();
  let failed = 0;
  for (let i = 0; i < missing.length; i += LOG_CONCURRENCY) {
    await Promise.all(
      missing.slice(i, i + LOG_CONCURRENCY).map(async (t) => {
        try {
          const log = await client.get(
            `/nodes/${encodeURIComponent(t.node)}/tasks/${encodeURIComponent(t.upid)}/log`,
            TaskLog,
            { limit: "50000" },
          );
          // Never evict a log this poll still needs, however many tasks the cluster lists.
          if (cache.size >= Math.max(LOG_CACHE_MAX, tasks.length)) {
            const oldest = cache.keys().next();
            if (!oldest.done) cache.delete(oldest.value);
          }
          cache.set(t.upid, parseVzdumpLog(log.data.map((l) => l.t)));
        } catch {
          // Not cached: tried again next poll.
          failed++;
          failedNodes.add(t.node);
        }
      }),
    );
  }
  if (failed > 0) errors.push(`${failed} backup task log${failed === 1 ? "" : "s"} could not be read`);
  return failedNodes;
}

/**
 * Backup jobs and each guest's backup state from the vzdump task history. Only the job list is required; a failing
 * node, job or log is reported in `errors` and the rest still counts.
 */
export async function collectBackups(
  client: HttpClient,
  nodes: { node: string; online: boolean }[],
  guestVmids: number[],
  cache: LogCache = defaultCache,
): Promise<Backups> {
  const errors: string[] = [];
  const unreadNodes = new Set<string>();
  const onlineNodes = nodes.filter((n) => n.online).map((n) => n.node);
  // An offline node's backup history cannot be read; say so, so "incomplete" always has a visible cause.
  for (const n of nodes) if (!n.online) errors.push(`backup tasks on ${n.node}: node offline`);
  const jobs = (await client.get("/cluster/backup", data(z.array(Job)))).data;
  const included = await Promise.all(
    jobs.map((j) =>
      client
        .get(`/cluster/backup/${encodeURIComponent(j.id)}/included_volumes`, Included)
        .then((r) => r.data.children.map((c) => c.id))
        .catch((e: unknown) => {
          errors.push(`guests of job ${j.id}: ${message(e)}`);
          return null;
        }),
    ),
  );
  const perNode = await Promise.all(
    onlineNodes.map((node) =>
      client
        .get(`/nodes/${encodeURIComponent(node)}/tasks`, data(z.array(VzdumpTask)), {
          typefilter: "vzdump",
          limit: "500",
        })
        .then((r) => r.data.map((t) => ({ ...t, node })))
        .catch((e: unknown) => {
          errors.push(`backup tasks on ${node}: ${message(e)}`);
          unreadNodes.add(node);
          return [];
        }),
    ),
  );
  const all = perNode.flat();
  const finished = all.flatMap((t): Task[] => (t.endtime === undefined ? [] : [{ ...t, endtime: t.endtime }]));
  // With every online node's task list read, logs of tasks not listed are dropped (an offline node's are fetched
  // again when it returns). Dropped before reading
  // so the cache only holds listed logs and the size cap never evicts one this poll needs.
  if (unreadNodes.size === 0) {
    const listed = new Set(finished.map((t) => t.upid));
    for (const upid of cache.keys()) if (!listed.has(upid)) cache.delete(upid);
  }
  const logFailedNodes = await readLogs(client, finished, cache, errors);
  // A guest's backups are recorded on whichever node ran them, which need not be its node today (migration), so
  // anything unread anywhere makes every guest's history uncertain.
  const complete = onlineNodes.length === nodes.length && unreadNodes.size === 0 && logFailedNodes.size === 0;
  const summary = summariseGuests(
    finished.flatMap((t) => {
      const log = cache.get(t.upid);
      return log && !log.streamed ? [{ endtime: t.endtime, log: withOwnResult(t, log) }] : [];
    }),
  );

  const covered = (enabled: boolean) =>
    new Set(jobs.flatMap((j, i) => ((j.enabled !== 0) === enabled ? (included[i] ?? []) : [])));
  const inEnabled = covered(true);
  const jobsIncomplete = included.some((x) => x === null);
  const inDisabled = covered(false);
  const lastRuns = onlineNodes.flatMap((node) => {
    // The newest run, job or single guest: a scheduled job covering one guest on a node also carries that guest's id.
    // A streamed one kept no backup, so it must not hide a failed job before it.
    const runs = finished
      .filter((t) => t.node === node && !cache.get(t.upid)?.streamed)
      .toSorted((a, b) => b.endtime - a.endtime);
    const newest = runs[0];
    // One container's good backup ("Back up now") says nothing about the others a job failed on before it.
    const job = runs.find((t) => t.id === "");
    const hides =
      newest && job && succeeded(newest.status) && !succeeded(job.status) && newest.endtime - job.endtime < WEEK_SEC;
    const run = hides ? job : newest;
    return run
      ? [
          {
            node,
            upid: run.upid,
            ok: succeeded(run.status),
            status: run.status ?? "unknown",
            endedAt: iso(run.endtime),
          },
        ]
      : [];
  });
  const oldest = all.reduce<number | null>((m, t) => (m === null || t.starttime < m ? t.starttime : m), null);
  return {
    jobs: jobs.map((j, i) => ({
      id: j.id,
      enabled: j.enabled !== 0,
      schedule: j.schedule ?? null,
      storage: j.storage ?? null,
      nextRunAt: j["next-run"] !== undefined ? iso(j["next-run"]) : null,
      vmids: included[i] ?? [],
      ownPick: Boolean(j.all) || Boolean(j.pool),
      node: j.node ?? null,
    })),
    guests: guestVmids.map((vmid): Backups["guests"][number] => {
      const s = summary.get(vmid);
      return {
        vmid,
        lastOkAt: s?.lastOkAt ?? null,
        lastOkStorage: s?.lastOkStorage ?? null,
        lastAttempt: s?.lastAttempt ?? null,
        job: inEnabled.has(vmid) ? "enabled" : jobsIncomplete ? "unknown" : inDisabled.has(vmid) ? "disabled" : "none",
        known: complete,
      };
    }),
    historySince: oldest === null ? null : iso(oldest),
    lastRuns,
    // Sorted so the Attention text does not change with the order calls happen to finish in.
    errors: errors.toSorted(),
  };
}
