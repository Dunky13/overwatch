import { and, asc, gte, lt, lte, eq, sql } from "drizzle-orm";
import type { Db } from "./db/client.ts";
import { metricRollups, metricSamples } from "./db/schema.ts";

export type Sample = { series: string; scope: string; ts: number; value: number };

export const RAW_RETENTION_MS = 48 * 3600_000;
export const ROLLUP_RETENTION_MS = 90 * 24 * 3600_000;
export const BUCKET_MS = 5 * 60_000;
const MAX_POINTS = 1500;

// Samples older than the raw retention are dropped: their 5-minute bucket may already be pruned, so a rollup
// recomputed from just the late sample would overwrite the real aggregate.
export function writeSamples(db: Db, samples: Sample[], nowMs: number = Date.now()): void {
  const fresh = samples.filter((s) => s.ts >= nowMs - RAW_RETENTION_MS);
  if (fresh.length === 0) return;
  db.transaction((tx) => {
    for (let i = 0; i < fresh.length; i += 200) {
      tx.insert(metricSamples)
        .values(fresh.slice(i, i + 200))
        .onConflictDoNothing()
        .run();
    }
  });
}

export type Point = { t: number; v: number; min?: number; max?: number };

export function downsample(points: Point[], max: number): Point[] {
  if (points.length <= max) return points;
  const size = Math.ceil(points.length / max);
  const out: Point[] = [];
  for (let i = 0; i < points.length; i += size) {
    const chunk = points.slice(i, i + size);
    const vs = chunk.map((p) => p.v);
    out.push({
      t: chunk[Math.floor(chunk.length / 2)]?.t ?? 0,
      v: vs.reduce((a, b) => a + b, 0) / vs.length,
      min: Math.min(...chunk.map((p) => p.min ?? p.v)),
      max: Math.max(...chunk.map((p) => p.max ?? p.v)),
    });
  }
  return out;
}

export function queryMetrics(
  db: Db,
  q: { series: string; scope: string | undefined; from: number; to: number; now: number },
): { resolution: "raw" | "5m" | "mixed"; points: Point[] } {
  const rawFrom = Math.max(q.from, q.now - RAW_RETENTION_MS);
  const scopeRaw = q.scope === undefined ? undefined : eq(metricSamples.scope, q.scope);
  const raw = db
    .select({ ts: metricSamples.ts, v: sql<number>`avg(${metricSamples.value})` })
    .from(metricSamples)
    .where(
      and(eq(metricSamples.series, q.series), gte(metricSamples.ts, rawFrom), lte(metricSamples.ts, q.to), scopeRaw),
    )
    .groupBy(metricSamples.ts)
    .orderBy(asc(metricSamples.ts))
    .all();

  let rolled: Point[] = [];
  if (q.from < rawFrom) {
    const scopeRoll = q.scope === undefined ? undefined : eq(metricRollups.scope, q.scope);
    rolled = db
      .select({
        t: metricRollups.bucket,
        v: sql<number>`avg(${metricRollups.avg})`,
        min: sql<number>`min(${metricRollups.min})`,
        max: sql<number>`max(${metricRollups.max})`,
      })
      .from(metricRollups)
      .where(
        and(
          eq(metricRollups.series, q.series),
          gte(metricRollups.bucket, q.from),
          lt(metricRollups.bucket, rawFrom),
          scopeRoll,
        ),
      )
      .groupBy(metricRollups.bucket)
      .orderBy(asc(metricRollups.bucket))
      .all();
  }
  const points = downsample([...rolled, ...raw.map((r) => ({ t: r.ts, v: r.v }))], MAX_POINTS);
  const resolution = rolled.length > 0 && raw.length > 0 ? "mixed" : rolled.length > 0 ? "5m" : "raw";
  return { resolution, points };
}

export function listSeries(db: Db): { series: string; scopes: string[] }[] {
  const rows = db
    .selectDistinct({ series: metricSamples.series, scope: metricSamples.scope })
    .from(metricSamples)
    .orderBy(asc(metricSamples.series), asc(metricSamples.scope))
    .all();
  const map = new Map<string, string[]>();
  for (const r of rows) map.set(r.series, [...(map.get(r.series) ?? []), r.scope]);
  return [...map].map(([series, scopes]) => ({ series, scopes }));
}

// Folds every complete 5-minute bucket that holds not-yet-rolled samples (including late/backdated ones) into
// metric_rollups, recomputing each touched bucket from all its raw samples, then prunes by retention.
export function rollupAndPrune(db: Db, now: number): void {
  const end = Math.floor(now / BUCKET_MS) * BUCKET_MS;
  db.transaction(() => {
    db.run(sql`INSERT OR REPLACE INTO metric_rollups (series, scope, bucket, avg, min, max, count)
      SELECT series, scope, (ts - (ts % ${BUCKET_MS})) AS bucket, avg(value), min(value), max(value), count(*)
      FROM metric_samples
      WHERE (series, scope, (ts - (ts % ${BUCKET_MS}))) IN (
        SELECT DISTINCT series, scope, (ts - (ts % ${BUCKET_MS})) FROM metric_samples WHERE rolled = 0 AND ts < ${end})
      GROUP BY series, scope, bucket`);
    db.run(sql`UPDATE metric_samples SET rolled = 1 WHERE rolled = 0 AND ts < ${end}`);
  });
  db.delete(metricSamples)
    .where(and(eq(metricSamples.rolled, 1), lt(metricSamples.ts, now - RAW_RETENTION_MS)))
    .run();
  db.delete(metricRollups)
    .where(lt(metricRollups.bucket, now - ROLLUP_RETENTION_MS))
    .run();
}
