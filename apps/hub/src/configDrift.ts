import type { AgentConfigRow, AgentConfigSample, AgentConfigView, SkillsSample } from "@overwatch/protocol";

type Peer = {
  summary: { id: string; name: string; roles: string[] };
  sections: {
    host: { collectors?: string[] | undefined } | null;
    agentConfig: AgentConfigSample | null;
    skills: SkillsSample | null;
  };
};
type File = Extract<AgentConfigSample, { ok: true }>["files"][number];

export type ConfigDrift = AgentConfigView & {
  // Host whose copy is newest for most of the differences; names the reference in the attention title.
  reference: string | null;
  differingFiles: number;
};

// Plugin and project skills differ by install state, not by what the owner keeps in sync.
const USER_SCOPES = new Set(["claude", "agents", "codex"]);
// The name the daemon advertises in `HostInfo.collectors`.
const COLLECTOR = "agentConfig";

/**
 * Compares the agent config fingerprints of the workstations that report them: servers and Pis carry little of this
 * and would flag every file. The newest copy of a path has the latest `modifiedAt`; a deleted file never wins. Offline
 * hosts take part with their stored section, unless the daemon says it no longer runs the collector (the stored
 * section is then stale).
 */
export function compareAgentConfig(hosts: Peer[]): Map<string, ConfigDrift> {
  const peers = hosts
    .flatMap((h) => {
      const cfg = h.sections.agentConfig;
      const collectors = h.sections.host?.collectors;
      if (!cfg?.ok || !h.summary.roles.includes("workstation") || (collectors && !collectors.includes(COLLECTOR)))
        return [];
      const skills = h.sections.skills;
      return [
        {
          id: h.summary.id,
          name: h.summary.name,
          cfg,
          files: new Map(cfg.files.map((f) => [f.path, f])),
          skills: skills?.ok ? new Set(skills.skills.filter((s) => USER_SCOPES.has(s.scope)).map((s) => s.name)) : null,
        },
      ];
    })
    .toSorted((a, b) => a.name.localeCompare(b.name));
  const out = new Map<string, ConfigDrift>();
  const paths = [...new Set(peers.flatMap((p) => [...p.files.keys()]))].toSorted();
  // Unreadable copies have no hash to compare, so they never count as the newest.
  const newestByPath = new Map(
    paths.map((path) => {
      let best: { host: string; file: File } | null = null;
      for (const p of peers) {
        const file = p.files.get(path);
        if (file?.sha256 && (!best || Date.parse(file.modifiedAt) > Date.parse(best.file.modifiedAt))) {
          best = { host: p.name, file };
        }
      }
      return [path, best];
    }),
  );

  for (const p of peers) {
    const votes = new Map<string, number>();
    const vote = (host: string) => votes.set(host, (votes.get(host) ?? 0) + 1);
    const rows: AgentConfigRow[] = [];
    let differingFiles = 0;
    for (const path of paths) {
      const mine = p.files.get(path);
      const best = newestByPath.get(path);
      const hash = mine?.sha256;
      if (mine && !hash) {
        rows.push({ ...mine, sha256: null, status: "unreadable" });
        continue;
      }
      if (!best) continue;
      // A truncated host may simply not have listed the file.
      if (!mine && p.cfg.truncated) continue;
      if (mine && hash && hash === best.file.sha256) {
        rows.push({ ...mine, sha256: hash, status: "same" });
        continue;
      }
      differingFiles++;
      vote(best.host);
      const newest = { newestHost: best.host, newestModifiedAt: best.file.modifiedAt };
      rows.push(
        mine && hash
          ? { ...mine, sha256: hash, status: "differs", ...newest }
          : { path, sha256: null, size: null, modifiedAt: null, status: "missing", ...newest },
      );
    }
    const missingSkills: AgentConfigView["missingSkills"] = [];
    if (p.skills) {
      const seen = new Set<string>();
      for (const o of peers) {
        if (o === p || !o.skills) continue;
        for (const name of [...o.skills].toSorted()) {
          if (p.skills.has(name) || seen.has(name)) continue;
          seen.add(name);
          missingSkills.push({ name, host: o.name });
          vote(o.name);
        }
      }
    }
    const reference = [...votes].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
    out.set(p.id, { truncated: p.cfg.truncated, rows, missingSkills, reference, differingFiles });
  }
  return out;
}
