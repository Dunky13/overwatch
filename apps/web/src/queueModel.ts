import { agentStateBucket, jobCancelled } from "@overwatch/protocol";

export type JobKind = "running" | "waiting" | "failed" | "done";

// agent-heavy's own buckets: running, paused and held (a lease) occupy a slot; queued and stashed wait; the rest is finished.
export const jobKind = (state: string, exitCode: number | null): JobKind => {
  if (jobCancelled(state, exitCode)) return "done";
  if (/fail|error/i.test(state) || (exitCode !== null && exitCode !== 0)) return "failed";
  const bucket = agentStateBucket(state);
  return bucket === "active" ? "running" : bucket === "waiting" ? "waiting" : "done";
};

export type JobLike = {
  kind?: "command" | "lease" | undefined;
  project: string | null;
  hostName: string;
  state: string;
  exitCode: number | null;
};
export type Ribbon = {
  project: string;
  host: string;
  kind: "running" | "waiting";
  count: number;
};

// Project queues (left) -> hosts (right). Only live work flows; finished and failed jobs are listed elsewhere.
export function ribbons(jobs: JobLike[]): Ribbon[] {
  const m = new Map<string, Ribbon>();
  for (const j of jobs) {
    const kind = jobKind(j.state, j.exitCode);
    // Leases hold a lane slot without a project or host work to draw; the lane sections list them.
    if ((kind !== "running" && kind !== "waiting") || j.kind === "lease") continue;
    const project = j.project || "unassigned";
    const key = `${project}\u0000${j.hostName}\u0000${kind}`;
    const r = m.get(key);
    if (r) r.count++;
    else m.set(key, { project, host: j.hostName, kind, count: 1 });
  }
  return [...m.values()];
}

export type Layout = { path: string; ribbon: Ribbon; width: number };

// Hand-computed cubic S-curves in a 100-wide viewBox; rows are `pitch` px apart. Ribbons that share a node are fanned
// out vertically so they never sit on top of each other.
export function layoutRibbons(rs: Ribbon[], projects: string[], hosts: string[], pitch: number): Layout[] {
  const pSeen = new Map<string, number>();
  const hSeen = new Map<string, number>();
  const pTotal = new Map<string, number>();
  const hTotal = new Map<string, number>();
  for (const r of rs) {
    pTotal.set(r.project, (pTotal.get(r.project) ?? 0) + 1);
    hTotal.set(r.host, (hTotal.get(r.host) ?? 0) + 1);
  }
  const fan = (seen: Map<string, number>, total: Map<string, number>, key: string) => {
    const i = seen.get(key) ?? 0;
    seen.set(key, i + 1);
    return (i - ((total.get(key) ?? 1) - 1) / 2) * 5;
  };
  return rs.map((r) => {
    const y0 = (projects.indexOf(r.project) + 0.5) * pitch + fan(pSeen, pTotal, r.project);
    const y1 = (hosts.indexOf(r.host) + 0.5) * pitch + fan(hSeen, hTotal, r.host);
    return {
      ribbon: r,
      width: Math.min(10, 2 + r.count * 1.5),
      path: `M0 ${y0.toFixed(1)} C50 ${y0.toFixed(1)} 50 ${y1.toFixed(1)} 100 ${y1.toFixed(1)}`,
    };
  });
}

export type LaneJob = JobLike & {
  id: number;
  hostId: string;
  lane: string | null;
  kind?: "command" | "lease" | undefined;
  canReorder?: boolean | undefined;
  queuePosition?: number | undefined;
};

/** One lane's live entries: running jobs and held leases first, then waiting ones in queue order. */
export function laneEntries<T extends LaneJob>(jobs: T[], hostId: string, lane: string): { active: T[]; waiting: T[] } {
  const mine = jobs.filter((j) => j.hostId === hostId && (j.lane ?? "default") === lane);
  const of = (k: JobKind) => mine.filter((j) => jobKind(j.state, j.exitCode) === k);
  const pos = (j: T) => j.queuePosition ?? Number.POSITIVE_INFINITY;
  return {
    active: of("running").toSorted((a, b) => a.id - b.id),
    waiting: of("waiting").toSorted((a, b) => pos(a) - pos(b) || a.id - b.id),
  };
}

/** `order` with `id` moved to `to` (clamped); unchanged when `id` is not in it. */
export function moveTo(order: number[], id: number, to: number): number[] {
  const from = order.indexOf(id);
  if (from < 0) return order;
  const next = order.filter((x) => x !== id);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, id);
  return next;
}
