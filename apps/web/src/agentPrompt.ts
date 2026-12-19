import type { AttentionItem, Severity } from "@overwatch/protocol";

export const SEV_LABEL: Record<Severity, string> = { critical: "Critical", warn: "Warning", info: "Info" };

// Approving a pairing means comparing the code shown on the new host: a person's job, not an agent's.
export const forAgent = (items: AttentionItem[]): AttentionItem[] =>
  items.filter((it) => it.kind !== "pairing-pending");

// The browser never runs anything: this only builds text for the owner to paste into a terminal.
export function agentPrompt(items: AttentionItem[], origin: string): string {
  const list = items
    .map((it, i) =>
      [
        `${i + 1}. [${SEV_LABEL[it.severity]}] ${it.title}`,
        `   ${it.detail}`,
        ...(it.host ? [`   On ${it.host.name}${it.path ? ` in ${it.path}` : ""}`] : []),
        `   Source: ${origin}${it.source.href}`,
      ].join("\n"),
    )
    .join("\n\n");
  return [
    `Overwatch, my homelab dashboard, reports ${items.length === 1 ? "this item" : "these items"} as needing attention:`,
    list,
    "For each item: find the root cause, fix it when the fix is safe and local to this machine, and tell me what you changed. " +
      "Ask me before anything destructive, outward-facing or on another machine. " +
      "List anything you could not fix and why.",
  ].join("\n\n");
}

// POSIX single quotes (bash, zsh, sh): only ' itself needs escaping. fish reads \' inside quotes differently.
export const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

export type AgentLocation = { host: { id: string; name: string } | null; path: string | null };

// Hosts that stopped reporting: their stored items stay listed, but the command cannot run there.
export const silentHosts = (items: AttentionItem[]): ReadonlySet<string> =>
  new Set(items.flatMap((it) => (it.kind === "host-silent" && it.host ? [it.host.id] : [])));

// One host (and folder) only when every picked item agrees on it and that host still reports.
export function commonLocation(items: AttentionItem[], silent: ReadonlySet<string>): AgentLocation {
  const locs = items.map((it) =>
    it.host && !silent.has(it.host.id) ? { host: it.host, path: it.path ?? null } : null,
  );
  const first = locs[0] ?? null;
  const sameHost = first !== null && locs.every((l) => l?.host?.id === first.host?.id);
  const samePath = sameHost && locs.every((l) => l?.path === first.path);
  return { host: sameHost ? first.host : null, path: samePath ? first.path : null };
}

// `--` keeps an edited prompt that starts with "-" from being read as a flag.
export function agentCommand(prompt: string, path: string | null): string {
  const run = `claude -- ${shellQuote(prompt)}`;
  return path ? `cd ${shellQuote(path)} && ${run}` : run;
}
