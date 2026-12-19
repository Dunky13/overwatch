import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import { metricQuery, useMetricCatalog } from "./queries.ts";
import { mergeSeries, toPoints, type Agg, type Point } from "./series.ts";

export const HOUR = 3_600_000;
export const rangeStart = (rangeMs: number): number => Math.floor((Date.now() - rangeMs) / 300_000) * 300_000;

// Combines every scope (host, queue, ...) of one series into a single line for overview sparklines.
export function useMergedSeries(series: string, agg: Agg, scopeFilter?: (scope: string) => boolean): Point[] {
  const catalog = useMetricCatalog();
  const scopes = useMemo(
    () =>
      (catalog.data?.series.find((s) => s.series === series)?.scopes ?? []).filter(
        (s) => !scopeFilter || scopeFilter(s),
      ),
    [catalog.data, series, scopeFilter],
  );
  const from = useMemo(() => rangeStart(24 * HOUR), []);
  const results = useQueries({ queries: scopes.map((s) => metricQuery(series, s, from)) });
  const data = results.map((r) => r.data);
  return useMemo(
    () =>
      mergeSeries(
        data.map((d) => (d ? toPoints(d) : [])),
        10 * 60_000,
        agg,
      ),
    [data.map((d) => d?.points.length ?? -1).join(","), agg],
  );
}

export const RANGES = [
  { id: "1h", label: "1 h", ms: HOUR },
  { id: "6h", label: "6 h", ms: 6 * HOUR },
  { id: "24h", label: "24 h", ms: 24 * HOUR },
  { id: "7d", label: "7 d", ms: 7 * 24 * HOUR },
  { id: "30d", label: "30 d", ms: 30 * 24 * HOUR },
] as const;

// One series fetched for several hosts at once (hero charts, small multiples).
export function useHostSeries(
  series: string,
  hosts: { id: string; name: string }[],
  rangeMs: number,
): { name: string; points: Point[]; pending: boolean }[] {
  const from = useMemo(() => rangeStart(rangeMs), [rangeMs]);
  const results = useQueries({ queries: hosts.map((h) => metricQuery(series, h.id, from)) });
  const sig = results.map((r) => r.data?.points.length ?? -1).join(",");
  return useMemo(
    () =>
      hosts.map((h, i) => ({
        name: h.name,
        points: results[i]?.data ? toPoints(results[i].data) : [],
        pending: results[i]?.isPending ?? true,
      })),
    [hosts.map((h) => h.id).join(","), sig],
  );
}
