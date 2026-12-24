import { and, desc, eq, ne } from "drizzle-orm";
import { OsUpdatesSample, type PiUpdate } from "@overwatch/protocol";
import type { Db } from "./db/client.ts";
import { executorJobs } from "./db/schema.ts";
import { type listHosts, readSection, shortName } from "./integrations/daemons/hosts.ts";
import { readSnapshot } from "./integrations/store.ts";
import { compareSemver, Semver } from "./releases.ts";

// First daemon that knows the `host.update` job.
export const PI_UPDATE_DAEMON = "0.1.7";
const LOG_TAIL = 8000;

type Host = Pick<ReturnType<typeof listHosts>[number], "summary">;

// A Pi that is off is never blocked: once it is on, its daemon updates itself first and then finds the job.
function blocked({ summary: h }: Host): PiUpdate["blocked"] {
  if (!h.online || h.info?.collectors?.includes("osUpdates")) return null;
  const version = Semver.safeParse(h.daemonVersion);
  const oldDaemon = !version.success || compareSemver(version.data, PI_UPDATE_DAEMON) < 0;
  return {
    oldDaemon,
    reason: oldDaemon
      ? `${h.name} needs daemon ${PI_UPDATE_DAEMON} or newer (it runs ${h.daemonVersion ?? "none yet"}).`
      : `${h.name} does not accept updates from Overwatch: check roles and [os_update] in its daemon.toml.`,
  };
}

function latestJob(db: Db, hostId: string): PiUpdate["job"] {
  const j = db
    .select()
    .from(executorJobs)
    .where(
      and(
        eq(executorJobs.hostId, hostId),
        eq(executorJobs.kind, "host.update"),
        // Only one that has not started can be taken back: as if it was never asked for.
        ne(executorJobs.status, "cancelled"),
      ),
    )
    .orderBy(desc(executorJobs.createdAt))
    .get();
  if (!j) return null;
  const running = j.status === "assigned" || j.status === "running";
  return {
    state: j.status === "queued" ? "waiting" : running ? "running" : j.status === "succeeded" ? "succeeded" : "failed",
    at: ((running ? j.assignedAt : j.finishedAt) ?? j.createdAt).toISOString(),
    log: j.logTail.slice(-LOG_TAIL),
  };
}

export function piUpdates(db: Db, hosts: Host[]): PiUpdate[] {
  const snap = readSnapshot(db, "k3s");
  const servers = new Set(
    snap?.id === "k3s" ? snap.data.nodes.filter((n) => n.controlPlane).map((n) => shortName(n.name)) : [],
  );
  return hosts
    .filter((h) => h.summary.roles.includes("pi"))
    .map((h) => {
      const job = latestJob(db, h.summary.id);
      const check = readSection(db, h.summary.id, "osUpdates", OsUpdatesSample);
      // What was waiting before the update says nothing about now; the Pi looks again right after it.
      const outdated = check?.ok && job?.state === "succeeded" && Date.parse(check.checkedAt) < Date.parse(job.at);
      return {
        hostId: h.summary.id,
        name: h.summary.name,
        online: h.summary.online,
        asleep: h.summary.asleep,
        controlPlane: servers.has(shortName(h.summary.info?.hostname ?? h.summary.name)),
        blocked: blocked(h),
        check: outdated ? null : check,
        job,
      };
    });
}
