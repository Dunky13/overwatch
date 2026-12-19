import { eq } from "drizzle-orm";
import { ExecutorCatalogSample } from "@overwatch/protocol";
import type { Db } from "../db/client.ts";
import { hosts } from "../db/schema.ts";
import { parseRoles, readSection } from "../integrations/daemons/hosts.ts";

export type Mirror = { hostId: string; scriptsDir: string; apps: string[] } | { error: string };

// The PVE executor host's local community-scripts mirror is the authority for what can be installed.
export function executorMirror(db: Db): Mirror {
  const host = db
    .select()
    .from(hosts)
    .where(eq(hosts.executor, true))
    .all()
    .find((h) => parseRoles(h).includes("pve"));
  if (!host) return { error: "No host with the pve role and the executor enabled has been enrolled" };
  const section = readSection(db, host.id, "executorCatalog", ExecutorCatalogSample);
  if (!section) return { error: `Executor host ${host.name} has not reported its script mirror yet (executorCatalog)` };
  if (!section.ok) return { error: `Executor host ${host.name} cannot list its script mirror: ${section.error}` };
  return { hostId: host.id, scriptsDir: section.scriptsDir, apps: section.apps };
}
