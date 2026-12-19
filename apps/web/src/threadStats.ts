export type ThreadLike = {
  source: string;
  project: string | null;
  hostName: string;
  updatedAt: string;
  archived: boolean;
};

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const THREAD_RANGES = [
  { id: "today", label: "Today", bucketMs: HOUR_MS, count: 24 },
  { id: "7d", label: "7d", bucketMs: DAY_MS, count: 7 },
  { id: "30d", label: "30d", bucketMs: DAY_MS, count: 30 },
  { id: "90d", label: "90d", bucketMs: DAY_MS, count: 90 },
] as const;
export type ThreadRange = (typeof THREAD_RANGES)[number];

export const projectName = (p: string | null): string => (p ? (p.split("/").filter(Boolean).pop() ?? p) : "no project");

// Counts threads (by last update) per bucket for each key. Buckets are aligned to `now` so the last one is "now".
export function bucketCounts<T extends { updatedAt: string }>(
  items: T[],
  key: (t: T) => string,
  now: number,
  bucketMs: number,
  count: number,
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const start = now - count * bucketMs;
  for (const it of items) {
    const t = Date.parse(it.updatedAt);
    if (!(t >= start && t <= now)) continue;
    const i = Math.min(count - 1, Math.floor((t - start) / bucketMs));
    const k = key(it);
    const arr = out.get(k) ?? Array.from({ length: count }, () => 0);
    arr[i] = (arr[i] ?? 0) + 1;
    out.set(k, arr);
  }
  return out;
}

export type TriadRow = { name: string; counts: number[]; total: number; share: number };

export function triad(counts: Map<string, number[]>, limit = 6): TriadRow[] {
  const rows = [...counts].map(([name, c]) => ({ name, counts: c, total: c.reduce((a, b) => a + b, 0) }));
  const sum = rows.reduce((a, r) => a + r.total, 0) || 1;
  return rows
    .toSorted((a, b) => b.total - a.total)
    .slice(0, limit)
    .map((r) => ({ ...r, share: r.total / sum }));
}
