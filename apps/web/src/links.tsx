import { useRef, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { repoPath, type HostSummary, type ProjectView } from "@overwatch/protocol";
import { HostName } from "./identity.tsx";
import { shortName } from "./integrations.ts";
import { useHosts, useProjects } from "./queries.ts";
import { projectName } from "./threadStats.ts";
import { remoteWebUrl } from "./url.ts";

// Whatever has a page is a link to it, wherever its name stands. Without a page the name stays plain text.

/** The machine that goes by this name: its name in Overwatch first, then the hostname it reports. */
export const hostNamed = (hosts: HostSummary[], name: string): HostSummary | undefined =>
  hosts.find((h) => shortName(h.name) === shortName(name)) ??
  hosts.find((h) => h.info && shortName(h.info.hostname) === shortName(name));

/** A machine or Proxmox or cluster node, by any name it goes by. */
export function HostLink({ name, children }: { name: string; children?: ReactNode }) {
  const host = hostNamed(useHosts().data?.hosts ?? [], name);
  const inner = children ?? <HostName name={name} size={14} />;
  return host ? (
    <Link className="name-link" to={`/hosts/${host.id}`}>
      {inner}
    </Link>
  ) : (
    inner
  );
}

/** The web page of its git remote. */
export const webOf = (p: ProjectView): string | null => {
  const remotes = p.git?.remotes ?? [];
  const origin = remotes.find((x) => x.name === "origin") ?? remotes[0];
  return origin ? remoteWebUrl(origin.url) : null;
};

/** The page of the repository a checkout belongs to. */
export const projectHref = (p: Pick<ProjectView, "hostId" | "path">) =>
  `/projects?${new URLSearchParams({ host: p.hostId, path: p.path })}`;

/**
 * The project that a folder, or the bare name an agent job reports, belongs to. Null when no machine reports it, and
 * when it fits two projects. Clones of one remote are one project, on any machine.
 */
export function findProject(all: ProjectView[], hostId: string | null, project: string | null): ProjectView | null {
  if (!project) return null;
  const here = all.filter((p) => hostId === null || p.hostId === hostId);
  const within = here.filter((p) => project === p.path || project.startsWith(`${p.path}/`));
  // Of folders inside each other the deepest counts.
  const deepest = Math.max(...within.map((p) => p.path.length));
  const found = project.startsWith("/")
    ? within.filter((p) => p.path.length === deepest)
    : here.filter((p) => projectName(p.path) === project);
  return new Set(found.map((p) => webOf(p)?.toLowerCase() ?? `${p.hostId}:${repoPath(p)}`)).size === 1
    ? (found[0] ?? null)
    : null;
}

export function ProjectLink({
  hostId,
  project,
  children,
}: {
  hostId: string | null;
  project: string | null;
  children: ReactNode;
}) {
  const found = findProject(useProjects().data?.projects ?? [], hostId, project);
  return found ? (
    <Link className="name-link" to={projectHref(found)}>
      {children}
    </Link>
  ) : (
    children
  );
}

/** The row a link points at, as in `/cluster?pod=…`: marked, and scrolled to once, not on every live refresh. */
export function useLinkedRow(param: string) {
  const linked = useSearchParams()[0].get(param);
  const scrolledTo = useRef<string | null>(null);
  return (id: string) =>
    id === linked
      ? {
          "aria-current": "true" as const,
          ref: (el: HTMLElement | null) => {
            if (!el || scrolledTo.current === linked) return;
            scrolledTo.current = linked;
            // After this commit: the shell scrolls a newly opened page to its top in a layout effect.
            queueMicrotask(() => el.scrollIntoView({ block: "center" }));
          },
        }
      : {};
}

/** Above a list that a link narrowed to one machine (`?host=`). */
export function OnlyHost({ id, all }: { id: string | null; all: string }) {
  const name = useHosts().data?.hosts.find((h) => h.id === id)?.name;
  return id === null ? null : (
    <p className="only">
      Only {name ?? "one machine"}. <Link to={all}>Show all machines</Link>
    </p>
  );
}
