import { ExecutorCatalogSample, HostInfo } from "@overwatch/protocol";
import type { Db } from "../db/client.ts";
import { hosts } from "../db/schema.ts";
import { parseRoles, readSection } from "../integrations/daemons/hosts.ts";
import { compareSemver, Semver } from "../releases.ts";

export type Mirror = { hostId: string; scriptsDir: string; apps: string[] } | { error: string };

// First daemon that knows bridge/VLAN, guest.update and wake jobs. An older one would put a container on the
// management network, so it gets no such jobs.
export const HOMELAB_DAEMON = "0.1.5";

/** The enrolled host that is this Proxmox node (a node is named after its hostname) and may run jobs on it. */
export function nodeExecutor(db: Db, node: string): { hostId: string } | { error: string; oldDaemon?: string } {
  const short = (s: string) => s.toLowerCase().split(".")[0] ?? "";
  const found = db
    .select()
    .from(hosts)
    .all()
    .filter((h) => parseRoles(h).includes("pve"))
    .map((h) => ({ host: h, info: readSection(db, h.id, "host", HostInfo) }))
    .find(({ host, info }) => short(info?.hostname ?? host.name) === short(node));
  if (!found)
    return {
      error: `${node} has no Overwatch daemon that manages Proxmox. Install it there with the pve role (see Machines).`,
    };
  const { host, info } = found;
  if (!host.executor) return { error: `The executor is off for ${host.name}: turn it on in Settings and its config.` };
  const version = Semver.safeParse(info?.daemonVersion);
  if (!version.success || compareSemver(version.data, HOMELAB_DAEMON) < 0)
    return {
      error: `${host.name} needs daemon ${HOMELAB_DAEMON} or newer (it runs ${info?.daemonVersion ?? "none yet"}).`,
      oldDaemon: host.id,
    };
  return { hostId: host.id };
}

// Each PVE node's local community-scripts mirror is the authority for what can be installed on it.
export function nodeMirror(db: Db, node: string): Mirror {
  const host = nodeExecutor(db, node);
  if ("error" in host) return host;
  const section = readSection(db, host.hostId, "executorCatalog", ExecutorCatalogSample);
  if (!section) return { error: `${node} has not reported its script mirror yet.` };
  if (!section.ok) return { error: `${node} cannot list its script mirror: ${section.error}` };
  return { hostId: host.hostId, scriptsDir: section.scriptsDir, apps: section.apps };
}
