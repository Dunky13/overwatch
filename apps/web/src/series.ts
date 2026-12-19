import type { z } from "zod";
import type { MetricSeries } from "@overwatch/protocol";

export type Point = { t: number; v: number };
export type Agg = "sum" | "avg" | "max";

export const toPoints = (s: z.infer<typeof MetricSeries>): Point[] =>
  s.points.map((p) => ({ t: Date.parse(p.t), v: p.v }));

// Align several series (different hosts sample at different instants) into fixed time buckets, then aggregate.
export function mergeSeries(all: Point[][], bucketMs: number, agg: Agg): Point[] {
  const buckets = new Map<number, number[]>();
  for (const pts of all) {
    // Average within a bucket per source first so busy sources do not outweigh quiet ones.
    const per = new Map<number, number[]>();
    for (const p of pts) {
      const b = Math.floor(p.t / bucketMs) * bucketMs;
      per.set(b, [...(per.get(b) ?? []), p.v]);
    }
    for (const [b, vs] of per) buckets.set(b, [...(buckets.get(b) ?? []), vs.reduce((a, c) => a + c, 0) / vs.length]);
  }
  return [...buckets]
    .toSorted((a, b) => a[0] - b[0])
    .map(([t, vs]) => {
      const sum = vs.reduce((a, c) => a + c, 0);
      return { t, v: agg === "sum" ? sum : agg === "avg" ? sum / vs.length : Math.max(...vs) };
    });
}

export type Unit = "percent" | "bytesPerSec" | "celsius" | "ms" | "count" | "bytes" | "load";
export function seriesUnit(name: string): Unit {
  if (/^host\.(cpu|mem|disk\.max|gpu|gpu\.mem)$|^printer\.ink$|loss$/.test(name)) return "percent";
  if (/net\.(rx|tx)$|throughput|traffic/.test(name)) return "bytesPerSec";
  if (/temp/.test(name)) return "celsius";
  if (/delay|latency|duration|wait$/.test(name)) return "ms";
  if (/peakmem/.test(name)) return "bytes";
  if (/load/.test(name)) return "load";
  return "count";
}

export type Bucketed = { key: string; t: number; values: { name: string; v: number | null }[] };

// Averages each host's points into fixed buckets ending at `to`; empty buckets stay null so gaps are visible.
export function bucketByHost(
  hosts: { name: string; points: Point[] }[],
  to: number,
  bucketMs: number,
  count: number,
): Bucketed[] {
  const end = Math.ceil(to / bucketMs) * bucketMs;
  return Array.from({ length: count }, (_, i) => {
    const start = end - (count - i) * bucketMs;
    return {
      key: String(start),
      t: start,
      values: hosts.map(({ name, points }) => {
        const inB = points.filter((p) => p.t >= start && p.t < start + bucketMs);
        return { name, v: inB.length ? inB.reduce((a, p) => a + p.v, 0) / inB.length : null };
      }),
    };
  });
}
