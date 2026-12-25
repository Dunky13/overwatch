import { and, desc, eq, notInArray } from "drizzle-orm";
import { OsUpdatesSample, type PackageDrift, type PiUpdate } from "@overwatch/protocol";
import type { Db } from "./db/client.ts";
import { executorJobs } from "./db/schema.ts";
import { readSection } from "./integrations/daemons/hosts.ts";

// "~" sorts before the end of the text, letters before anything else.
const weight = (c: string | undefined) =>
  c === undefined ? 0 : c === "~" ? -1 : /[a-z]/i.test(c) ? c.charCodeAt(0) : c.charCodeAt(0) + 256;

function comparePart(a: string, b: string): number {
  // Text and numbers take turns, starting with text: "1.10" is "", 1, ".", 10.
  const [x, y] = [a, b].map((s) => s.split(/(\d+)/));
  for (let i = 0; i < Math.max(x?.length ?? 0, y?.length ?? 0); i++) {
    const [p, q] = [x?.[i] ?? "", y?.[i] ?? ""];
    if (i % 2 === 1) {
      const d = BigInt(p || 0) - BigInt(q || 0);
      if (d !== 0n) return d < 0n ? -1 : 1;
    } else
      for (let k = 0; k < Math.max(p.length, q.length); k++) {
        const d = weight(p[k]) - weight(q[k]);
        if (d !== 0) return d;
      }
  }
  return 0;
}

/** Debian's order of versions ([epoch:]upstream[-revision]), as in deb-version(7). */
export function compareDebian(a: string, b: string): number {
  const split = (v: string) => {
    const colon = v.indexOf(":");
    const rest = v.slice(colon + 1);
    const dash = rest.lastIndexOf("-");
    return {
      epoch: colon < 0 ? "0" : v.slice(0, colon),
      upstream: dash < 0 ? rest : rest.slice(0, dash),
      revision: dash < 0 ? "" : rest.slice(dash + 1),
    };
  };
  const [x, y] = [split(a), split(b)];
  return comparePart(x.epoch, y.epoch) || comparePart(x.upstream, y.upstream) || comparePart(x.revision, y.revision);
}

/** Which packages the Pis have in different versions. Each has its own system, so they can grow apart. */
export function packageDrift(db: Db, pis: PiUpdate[]): PackageDrift {
  const behind = new Map<string, number>();
  const found = new Map<string, Map<string, string[]>>();
  for (const p of pis) {
    const s = readSection(db, p.hostId, "osUpdates", OsUpdatesSample);
    // A Pi that was switched off on purpose still has what it had; one that stopped answering may have changed.
    const known = p.online ? !p.blocked : p.asleep;
    if (!known || !s?.ok || !s.packages) continue;
    // An update that runs, or ended since, may have changed the packages, also when it failed. One that waits has not.
    const last = db
      .select()
      .from(executorJobs)
      .where(
        and(
          eq(executorJobs.hostId, p.hostId),
          eq(executorJobs.kind, "host.update"),
          notInArray(executorJobs.status, ["queued", "cancelled"]),
        ),
      )
      .orderBy(desc(executorJobs.createdAt))
      .get();
    if (last && (!last.finishedAt || Date.parse(s.checkedAt) < last.finishedAt.getTime())) continue;
    behind.set(p.name, 0);
    for (const [name, version] of Object.entries(s.packages)) {
      const versions = found.get(name) ?? new Map<string, string[]>();
      versions.set(version, [...(versions.get(version) ?? []), p.name]);
      found.set(name, versions);
    }
  }
  const packages = [...found]
    .filter(([, versions]) => versions.size > 1)
    .map(([name, versions]) => ({
      name,
      versions: [...versions]
        .map(([version, on]) => ({ version, on }))
        .toSorted((a, b) => compareDebian(b.version, a.version)),
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  for (const { versions } of packages)
    for (const { on } of versions.slice(1)) for (const name of on) behind.set(name, (behind.get(name) ?? 0) + 1);
  return {
    compared: [...behind].map(([name, n]) => ({ name, behind: n })),
    notCompared: pis.map((p) => p.name).filter((name) => !behind.has(name)),
    shared: [...found.values()].filter((v) => [...v.values()].flat().length > 1).length,
    packages,
  };
}
