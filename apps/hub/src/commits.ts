import { and, eq, gte, lte } from "drizzle-orm";
import type { ProjectActivity } from "@overwatch/protocol";
import type { z } from "zod";
import type { Db } from "./db/client.ts";
import { hosts, projectCommitDays } from "./db/schema.ts";
import { localDate } from "./usage.ts";

const DAY = 86_400_000;

// Per-project daily commit counts over the last `days` days (for the activity heatmap).
export function projectActivity(db: Db, days: number, now: Date): z.infer<typeof ProjectActivity> {
  const to = localDate(now);
  const from = localDate(new Date(now.getTime() - (days - 1) * DAY));
  const rows = db
    .select({ c: projectCommitDays, hostName: hosts.name })
    .from(projectCommitDays)
    .innerJoin(hosts, eq(hosts.id, projectCommitDays.hostId))
    .where(and(gte(projectCommitDays.date, from), lte(projectCommitDays.date, to)))
    .all();
  const totals = new Map<string, number>();
  const projects = new Map<string, z.infer<typeof ProjectActivity>["projects"][number]>();
  for (const { c, hostName } of rows) {
    totals.set(c.date, (totals.get(c.date) ?? 0) + c.count);
    const key = `${c.hostId}:${c.path}`;
    const p = projects.get(key) ?? {
      hostId: c.hostId,
      hostName,
      path: c.path,
      name: c.path.split("/").filter(Boolean).at(-1) ?? c.path,
      total: 0,
      byDay: [],
    };
    p.total += c.count;
    p.byDay.push({ date: c.date, count: c.count });
    projects.set(key, p);
  }
  return {
    days,
    from,
    to,
    totals: [...totals].map(([date, count]) => ({ date, count })).toSorted((a, b) => a.date.localeCompare(b.date)),
    projects: [...projects.values()]
      .map((p) => ({ ...p, byDay: p.byDay.toSorted((a, b) => a.date.localeCompare(b.date)) }))
      .toSorted((a, b) => b.total - a.total),
  };
}
