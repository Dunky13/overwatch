import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { TraceList } from "@overwatch/protocol";
import type { Db } from "./db/client.ts";
import { hosts, llmTraceHosts, llmTraces } from "./db/schema.ts";
import { parseJson } from "./json.ts";

export const TRACE_RETENTION_MS = 30 * 86_400_000;
const DAY_MS = 86_400_000;
// A host whose last batch is older than this is shown as not capturing.
const CAPTURE_STALE_MS = 15 * 60_000;
const Tools = z.array(z.string());

export function pruneTraces(db: Db, now: number): void {
  db.delete(llmTraces)
    .where(lt(llmTraces.at, new Date(now - TRACE_RETENTION_MS)))
    .run();
}

export type TraceQuery = {
  host?: string | undefined;
  project?: string | undefined;
  model?: string | undefined;
  tool?: string | undefined;
  session?: string | undefined;
  q?: string | undefined;
  before?: string | undefined;
  limit: number;
};

// Pages are keyed on (at, host, id), newest first, so rows sharing a millisecond are neither skipped nor repeated.
const cursor = (t: { at: Date; hostId: string; id: string }) => `${t.at.getTime()}~${t.hostId}~${t.id}`;
const Cursor = z
  .string()
  .regex(/^\d+~[^~]+~[0-9a-f]{16}$/)
  .transform((c) => {
    const [at = "", hostId = "", id = ""] = c.split("~");
    return { at: Number(at), hostId, id };
  });
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Newest first, filtered; the first page also carries what the filters can choose from and capture per host. */
export function listTraces(db: Db, q: TraceQuery, now: Date): z.infer<typeof TraceList> {
  const before = q.before ? Cursor.parse(q.before) : null;
  const pattern = q.q ? like(q.q) : null;
  const where = and(
    q.host ? eq(llmTraces.hostId, q.host) : undefined,
    q.project ? eq(llmTraces.project, q.project) : undefined,
    q.model ? eq(llmTraces.model, q.model) : undefined,
    q.session ? eq(llmTraces.session, q.session) : undefined,
    // Exact match inside the stored JSON array (tool names contain "_", a LIKE wildcard).
    q.tool ? sql`exists (select 1 from json_each(${llmTraces.tools}) where value = ${q.tool})` : undefined,
    pattern
      ? sql`(${llmTraces.project} like ${pattern} escape '\\' or ${llmTraces.model} like ${pattern} escape '\\' or ${llmTraces.session} like ${pattern} escape '\\' or exists (select 1 from json_each(${llmTraces.tools}) where value like ${pattern} escape '\\'))`
      : undefined,
    before
      ? sql`(${llmTraces.at}, ${llmTraces.hostId}, ${llmTraces.id}) < (${before.at}, ${before.hostId}, ${before.id})`
      : undefined,
  );
  const rows = db
    .select({ t: llmTraces, hostName: hosts.name })
    .from(llmTraces)
    .leftJoin(hosts, eq(hosts.id, llmTraces.hostId))
    .where(where)
    .orderBy(desc(llmTraces.at), desc(llmTraces.hostId), desc(llmTraces.id))
    .limit(q.limit + 1)
    .all();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  const traces = page.map(({ t, hostName }) => ({
    hostId: t.hostId,
    hostName: hostName ?? t.hostId,
    id: t.id,
    at: t.at.toISOString(),
    source: t.source,
    session: t.session,
    project: t.project,
    model: t.model,
    inputTokens: t.inputTokens,
    outputTokens: t.outputTokens,
    cacheReadTokens: t.cacheReadTokens,
    cacheWriteTokens: t.cacheWriteTokens,
    tools: parseJson(t.tools, Tools),
  }));
  const nextBefore = rows.length > q.limit && last ? cursor(last.t) : null;
  const retentionDays = TRACE_RETENTION_MS / DAY_MS;
  // Older pages skip the aggregates: they are the first page's.
  if (before) return { traces, nextBefore, retentionDays };
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
  const facet = (col: typeof llmTraces.model | typeof llmTraces.project) =>
    db
      .selectDistinct({ v: col })
      .from(llmTraces)
      .where(gte(llmTraces.at, weekAgo))
      .all()
      .flatMap((r) => (r.v ? [r.v] : []))
      .toSorted();
  const tools = db
    .all<{ v: unknown }>(
      sql`select distinct j.value as v from ${llmTraces}, json_each(${llmTraces.tools}) j where ${llmTraces.at} >= ${weekAgo.getTime()} order by v`,
    )
    .flatMap((r) => (typeof r.v === "string" ? [r.v] : []));
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const perHost = db
    .select({
      hostId: llmTraces.hostId,
      count24h: sql<number>`sum(case when ${llmTraces.at} >= ${dayAgo.getTime()} then 1 else 0 end)`,
      tokens24h: sql<number>`sum(case when ${llmTraces.at} >= ${dayAgo.getTime()} then ${llmTraces.inputTokens} + ${llmTraces.outputTokens} + ${llmTraces.cacheReadTokens} + ${llmTraces.cacheWriteTokens} else 0 end)`,
      lastTraceAt: sql<number>`max(${llmTraces.at})`,
      stored: sql<number>`count(*)`,
    })
    .from(llmTraces)
    .groupBy(llmTraces.hostId)
    .all();
  const stats = new Map(perHost.map((h) => [h.hostId, h]));
  const pipeline = db
    .select({ p: llmTraceHosts, name: hosts.name })
    .from(llmTraceHosts)
    .leftJoin(hosts, eq(hosts.id, llmTraceHosts.hostId))
    .all()
    .map(({ p, name }) => {
      const s = stats.get(p.hostId);
      return {
        hostId: p.hostId,
        hostName: name ?? p.hostId,
        lastReportAt: p.lastReportAt.toISOString(),
        capturing: now.getTime() - p.lastReportAt.getTime() < CAPTURE_STALE_MS,
        lastBatch: p.lastBatch,
        lastDropped: p.lastDropped,
        droppedTotal: p.droppedTotal,
        count24h: Number(s?.count24h ?? 0),
        tokens24h: Number(s?.tokens24h ?? 0),
        stored: Number(s?.stored ?? 0),
        lastTraceAt: s?.lastTraceAt ? new Date(Number(s.lastTraceAt)).toISOString() : null,
      };
    });
  return {
    traces,
    nextBefore,
    models: facet(llmTraces.model),
    projects: facet(llmTraces.project),
    tools,
    pipeline,
    retentionDays,
  };
}
