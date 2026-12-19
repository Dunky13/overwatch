import type { ActivityItem } from "@overwatch/protocol";
import type { z } from "zod";
import type { Snapshots } from "./attention.ts";
import type { allSections } from "./integrations/daemons/hosts.ts";

type Item = z.infer<typeof ActivityItem>;
export const ACTIVITY_LIMIT = 48;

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
        href: p.htmlUrl ?? "/dev",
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
      });
    }
  }
  return items.toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit);
}
