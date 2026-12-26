import {
  isT3Transcript,
  jobCancelled,
  jobWaiting,
  type ActivityItem,
  type GoingOn,
  type Plan,
  type WhatsGoingOn,
} from "@overwatch/protocol";
import type { z } from "zod";
import type { Snapshots } from "./attention.ts";
import type { allSections } from "./integrations/daemons/hosts.ts";

type Item = z.infer<typeof ActivityItem>;
export const ACTIVITY_LIMIT = 48;

const jobFailed = (j: { state: string; exitCode: number | null }) =>
  !jobCancelled(j.state, j.exitCode) && (/fail|error/i.test(j.state) || Boolean(j.exitCode));

const base = (p: string | null) => p?.split("/").filter(Boolean).at(-1) ?? null;

/** The reported project a thread's working folder belongs to (deepest match), as a Projects page link. */
export function threadHref(hostId: string, cwd: string | null, projectPaths: readonly string[]): string | null {
  if (!cwd?.startsWith("/")) return null; // T3 Code gives a name, not a path
  const match = projectPaths
    .filter((p) => cwd === p || cwd.startsWith(`${p}/`))
    .reduce<string | null>((a, p) => (a === null || p.length > a.length ? p : a), null);
  return match === null ? null : `/projects?${new URLSearchParams({ host: hostId, path: match })}`;
}

// Latest agent work across machines: LLM threads, agent-queue jobs, open PRs and CI runs; newest first.
export function recentActivity(
  hosts: { id: string; name: string; sections: ReturnType<typeof allSections> }[],
  snap: Snapshots,
  limit = ACTIVITY_LIMIT,
): Item[] {
  const items: Item[] = [];
  for (const h of hosts) {
    const projectPaths = h.sections.projects?.ok ? h.sections.projects.projects.map((p) => p.path) : [];
    if (h.sections.llmThreads?.ok) {
      for (const t of h.sections.llmThreads.recent) {
        if (t.archived) continue;
        // A thread has no page of its own (T3 Code and Claude transcripts have no shareable URL): link its project.
        const href = threadHref(h.id, t.project, projectPaths);
        items.push({
          kind: "thread",
          title: t.title ?? "(untitled thread)",
          subtitle: [base(t.project), t.provider].filter(Boolean).join(" · "),
          agent: t.source,
          host: h.name,
          hostId: h.id,
          at: t.updatedAt,
          ...(href ? { href } : {}),
        });
      }
    }
    if (h.sections.agentQueue?.ok) {
      for (const j of h.sections.agentQueue.jobs) {
        const at = j.finishedAt ?? j.startedAt ?? j.submittedAt;
        if (!at) continue;
        items.push({
          kind: "job",
          title: j.title ?? `Job #${j.id}`,
          subtitle: [j.state, [j.project, j.branch].filter(Boolean).join("@")].filter(Boolean).join(" · "),
          agent: "agent-heavy",
          host: h.name,
          hostId: h.id,
          at,
          href: `/queue?${new URLSearchParams({ job: `${h.id}:${j.id}` })}`,
          failed: jobFailed(j),
        });
      }
    }
  }
  for (const f of snap.forges?.forges ?? []) {
    for (const p of f.prs) {
      items.push({
        kind: "pr",
        title: p.title,
        subtitle: `${p.repo} #${p.number}`,
        agent: p.author || f.kind,
        host: f.name,
        hostId: null,
        at: p.updatedAt,
        href: p.htmlUrl ?? "/projects",
      });
    }
    for (const r of f.runs) {
      if (!r.startedAt) continue;
      items.push({
        kind: "ci",
        title: `CI ${r.status}: ${r.repo}`,
        subtitle: r.branch ?? "",
        agent: "ci",
        host: f.name,
        hostId: null,
        at: r.startedAt,
        ...(r.htmlUrl ? { href: r.htmlUrl } : {}),
        failed: r.status === "failure",
      });
    }
  }
  return items.toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit);
}

const DAY = 86_400_000;
// Room for a busy day: a project's page picks its own rows out of these.
const ENDED_LIMIT = 400;
const CI_STATE: Partial<Record<string, GoingOn["state"]>> = {
  success: "done",
  failure: "failed",
  running: "running",
  cancelled: "stopped",
};
// A transcript without a T3 Code thread has no end mark: written to this recently, its agent is at work.
const FRESH_MS = 3 * 60_000;

/** What runs now and what ended in the last day, across machines, CI and Overwatch's own actions. */
export function whatsGoingOn(
  hosts: { id: string; name: string; online: boolean; sections: ReturnType<typeof allSections> }[],
  snap: Snapshots,
  plans: Plan[],
  now: Date,
): WhatsGoingOn {
  const items: GoingOn[] = [];
  let waiting = 0;
  const recent = (at: string) => now.getTime() - Date.parse(at) < DAY;
  for (const h of hosts) {
    const paths = h.sections.projects?.ok ? h.sections.projects.projects.map((p) => p.path) : [];
    const threads = h.sections.llmThreads?.ok ? h.sections.llmThreads : null;
    const t3 = threads?.timeline?.threads ?? [];
    for (const t of t3) {
      const spans = [...t.spans, ...(t.subagents?.spans ?? [])];
      const last = spans.toSorted((a, b) => Date.parse(b.end) - Date.parse(a.end))[0];
      if (!last || !recent(last.end)) continue;
      const open = h.online ? spans.find((s) => s.status === "running") : undefined;
      const href = threadHref(h.id, t.project, paths);
      items.push({
        id: `thread:${h.id}:${t.id}`,
        kind: "thread",
        title: t.title ?? "Untitled thread",
        project: base(t.project),
        where: h.name,
        at: open?.start ?? last.end,
        state: open
          ? "running"
          : last.status === "completed"
            ? "done"
            : last.status === "failed"
              ? "failed"
              : "stopped",
        ...(href ? { href } : {}),
      });
    }
    for (const t of threads?.recent ?? []) {
      if (t.archived || t.source === "t3code" || isT3Transcript(t, t3) || !recent(t.updatedAt)) continue;
      const busy = h.online && now.getTime() - Date.parse(t.updatedAt) < FRESH_MS;
      const href = threadHref(h.id, t.project, paths);
      items.push({
        id: `thread:${h.id}:${t.id}`,
        kind: "thread",
        title: t.title ?? "Untitled thread",
        project: base(t.project),
        where: h.name,
        at: busy ? (t.createdAt ?? t.updatedAt) : t.updatedAt,
        state: busy ? "running" : "stopped",
        ...(href ? { href } : {}),
      });
    }
    for (const j of h.sections.agentQueue?.ok ? h.sections.agentQueue.jobs : []) {
      if (j.kind === "lease") continue;
      if (jobWaiting(j)) waiting++;
      // Paused work is neither running nor done; the queue page shows it.
      const running = !j.finishedAt && j.state === "running" && h.online;
      const at = j.finishedAt ?? j.startedAt;
      if (!at || !(running || (j.finishedAt && recent(at)))) continue;
      items.push({
        id: `job:${h.id}:${j.id}`,
        kind: "job",
        title: j.title ?? `Job ${j.id}`,
        project: j.project || null,
        where: h.name,
        at,
        state: running ? "running" : jobCancelled(j.state, j.exitCode) ? "stopped" : jobFailed(j) ? "failed" : "done",
        href: `/queue?${new URLSearchParams({ job: `${h.id}:${j.id}` })}`,
      });
    }
  }
  for (const f of snap.forges?.forges ?? [])
    for (const r of f.runs) {
      if (!r.startedAt) continue;
      const end =
        r.durationSec === null ? null : new Date(Date.parse(r.startedAt) + r.durationSec * 1000).toISOString();
      const state = CI_STATE[r.status];
      if (!state || !recent(end ?? r.startedAt)) continue;
      items.push({
        id: `ci:${f.name}:${r.repo}:${r.id}`,
        kind: "ci",
        title: `CI of ${r.repo.split("/").at(-1) ?? r.repo}${r.branch ? `, ${r.branch}` : ""}`,
        project: r.repo,
        where: f.name,
        at: state === "running" ? r.startedAt : (end ?? r.startedAt),
        state,
        ...(r.htmlUrl ? { href: r.htmlUrl } : {}),
      });
    }
  for (const p of plans) {
    const e = p.execution;
    if (!e || e.dryRun) continue;
    const at = e.finishedAt ?? e.startedAt;
    if (!recent(at)) continue;
    items.push({
      id: `action:${p.id}`,
      kind: "action",
      title: p.title,
      project: null,
      where: "Overwatch",
      at,
      state: e.status === "running" ? "running" : e.status === "succeeded" ? "done" : "failed",
      href: `/actions?plan=${p.id}`,
    });
  }
  // A push starts several runs. One row per branch and outcome, so a success never hides a failure or a run still going.
  const seen = new Set<string>();
  const sorted = items
    .toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .filter((i) => {
      const key = i.kind === "ci" ? `${i.where}:${i.project}:${i.title}:${i.state}` : i.id;
      return !seen.has(key) && seen.add(key);
    });
  // Agents first: CI follows from what they do.
  const order: GoingOn["kind"][] = ["thread", "job", "action", "ci"];
  return {
    running: sorted
      .filter((i) => i.state === "running")
      .toSorted((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind)),
    waiting,
    ended: sorted.filter((i) => i.state !== "running").slice(0, ENDED_LIMIT),
  };
}
