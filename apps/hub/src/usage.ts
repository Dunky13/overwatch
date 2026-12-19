import { and, eq, gte, lte } from "drizzle-orm";
import type { UsageResponse } from "@overwatch/protocol";
import type { z } from "zod";
import type { Db } from "./db/client.ts";
import { hosts, llmUsageDaily } from "./db/schema.ts";
import { costOf, normalizeModel, PRICING_VERIFIED_AT } from "./pricing.ts";

type Resp = z.infer<typeof UsageResponse>;
export type UsageRow = {
  hostId: string;
  hostName: string;
  date: string;
  source: string;
  model: string;
  project: string; // "" = unknown
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  sessions: number;
};

export const RANGE_DAYS = { today: 1, "7d": 7, "30d": 30, "90d": 90, "6m": 182 } as const;
const TOP_GROUPS = 7;
const DAY = 86_400_000;

// Calendar day in the hub's timezone (TZ), matching the host-local dates daemons report.
export function localDate(d: Date): string {
  return d.toLocaleDateString("en-CA");
}
const addDays = (date: string, n: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const datesBetween = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};

export function loadUsageRows(db: Db, from: string, to: string): UsageRow[] {
  return db
    .select({ u: llmUsageDaily, hostName: hosts.name })
    .from(llmUsageDaily)
    .innerJoin(hosts, eq(hosts.id, llmUsageDaily.hostId))
    .where(and(gte(llmUsageDaily.date, from), lte(llmUsageDaily.date, to)))
    .all()
    .map(({ u, hostName }) => ({
      hostId: u.hostId,
      hostName,
      date: u.date,
      source: u.source,
      model: normalizeModel(u.model),
      project: u.project,
      input: u.inputTokens,
      output: u.outputTokens,
      cacheRead: u.cacheReadTokens,
      cacheWrite: u.cacheWriteTokens,
      sessions: u.sessions,
    }));
}

const basename = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
const tokensOf = (r: UsageRow) => r.input + r.output;
const costRow = (r: UsageRow) =>
  costOf(r.model, { input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite }) ?? 0;

const keyers = {
  host: (r: UsageRow) => ({ key: r.hostId, label: r.hostName }),
  model: (r: UsageRow) => ({ key: r.model, label: r.model }),
  project: (r: UsageRow) => ({ key: r.project || "(none)", label: r.project ? basename(r.project) : "(no project)" }),
  source: (r: UsageRow) => ({ key: r.source, label: r.source }),
} as const;

export function computeUsage(
  rows: readonly UsageRow[],
  opts: { range: Resp["range"]; groupBy: Resp["groupBy"]; metric: Resp["metric"]; today: string },
): Resp {
  const n = RANGE_DAYS[opts.range];
  const to = opts.today;
  const from = addDays(to, -(n - 1));
  const previousTo = addDays(from, -1);
  const previousFrom = addDays(previousTo, -(n - 1));
  const cur = rows.filter((r) => r.date >= from && r.date <= to);
  const prev = rows.filter((r) => r.date >= previousFrom && r.date <= previousTo);
  const sum = (rs: UsageRow[], f: (r: UsageRow) => number) => rs.reduce((a, r) => a + f(r), 0);
  const kpi = (f: (r: UsageRow) => number) => {
    const value = sum(cur, f);
    const previous = sum(prev, f);
    return { value, previous, deltaPct: previous > 0 ? ((value - previous) / previous) * 100 : null };
  };
  const value = opts.metric === "tokens" ? tokensOf : costRow;
  const dates = datesBetween(from, to);
  const byDate = Map.groupBy(cur, (r) => r.date);

  const series = (key: (r: UsageRow) => { key: string; label: string }) => {
    const totals = new Map<string, { label: string; total: number; daily: number[] }>();
    for (const r of cur) {
      const k = key(r);
      const e = totals.get(k.key) ?? { label: k.label, total: 0, daily: Array.from({ length: dates.length }, () => 0) };
      const v = value(r);
      e.total += v;
      const i = dates.indexOf(r.date);
      if (i >= 0) e.daily[i] = (e.daily[i] ?? 0) + v;
      totals.set(k.key, e);
    }
    const grand = [...totals.values()].reduce((a, e) => a + e.total, 0);
    return [...totals]
      .map(([k, e]) => ({
        key: k,
        label: e.label,
        value: e.total,
        share: grand > 0 ? e.total / grand : 0,
        daily: e.daily,
      }))
      .toSorted((a, b) => b.value - a.value);
  };

  const mainKey = keyers[opts.groupBy];
  const ranked = series(mainKey);
  const top = ranked.slice(0, TOP_GROUPS);
  const hasOther = ranked.length > TOP_GROUPS;
  const topKeys = new Set(top.map((g) => g.key));
  const groups = [
    ...top.map((g) => ({ key: g.key, label: g.label })),
    ...(hasOther ? [{ key: "other", label: "Other" }] : []),
  ];

  const days = dates.map((date) => {
    const acc = new Map<string, number>();
    for (const r of byDate.get(date) ?? []) {
      const k = mainKey(r).key;
      const gk = topKeys.has(k) ? k : "other";
      acc.set(gk, (acc.get(gk) ?? 0) + value(r));
    }
    return {
      date,
      partial: date === to,
      total: [...acc.values()].reduce((a, b) => a + b, 0),
      values: groups.map((g) => ({ key: g.key, value: acc.get(g.key) ?? 0 })),
    };
  });

  const unknown = new Map<string, { model: string; source: string; tokens: number }>();
  for (const r of cur) {
    if (costOf(r.model, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) === null) {
      const u = unknown.get(`${r.source}/${r.model}`) ?? { model: r.model, source: r.source, tokens: 0 };
      u.tokens += tokensOf(r);
      unknown.set(`${r.source}/${r.model}`, u);
    }
  }

  return {
    range: opts.range,
    groupBy: opts.groupBy,
    metric: opts.metric,
    from,
    to,
    previousFrom,
    previousTo,
    kpis: { tokens: kpi(tokensOf), cost: kpi(costRow), sessions: kpi((r) => r.sessions) },
    tokenParts: {
      input: sum(cur, (r) => r.input),
      output: sum(cur, (r) => r.output),
      cacheRead: sum(cur, (r) => r.cacheRead),
      cacheWrite: sum(cur, (r) => r.cacheWrite),
    },
    groups,
    days,
    models: series(keyers.model),
    projects: series(keyers.project),
    hosts: series(keyers.host),
    unknownModels: [...unknown.values()].toSorted((a, b) => b.tokens - a.tokens),
    pricing: { verifiedAt: PRICING_VERIFIED_AT },
  };
}

export function usageFor(
  db: Db,
  q: { range: Resp["range"]; groupBy: Resp["groupBy"]; metric: Resp["metric"] },
  now: Date,
): Resp {
  const today = localDate(now);
  const n = RANGE_DAYS[q.range];
  return computeUsage(loadUsageRows(db, addDays(today, -(2 * n - 1)), today), { ...q, today });
}
