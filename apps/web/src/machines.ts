import type { z } from "zod";
import type { AttentionItem, HomelabView, HostSummary, ProxmoxSnapshot } from "@overwatch/protocol";
import type { Need } from "./containers.ts";
import { bytes, percent, plural, relTime, uptime } from "./format.ts";
import { settled, shortName, unreadText, useK3sData, useProxmoxData, useTailscaleData } from "./integrations.ts";
import { useHomelab, useHosts, useOverview } from "./queries.ts";

type Pve = z.infer<typeof ProxmoxSnapshot>;

/** What there is to say about a thing, as serious as Home says it is. */
export type Note = Pick<Need, "tone" | "text"> & { kind: string };
export type Machine = {
  name: string;
  /** Null for a Proxmox node without Overwatch on it: Proxmox is all that is known, and it has no page. */
  h: HostSummary | null;
  node: Pve["nodes"][number] | null;
  /** The containers and VMs on it. */
  guests: Pve["guests"];
  /** Worst first. */
  needs: Note[];
  facts: string[];
  /** Something about it was not read, so it may not be called good. */
  unsure: boolean;
};
type Sources = {
  hosts: HostSummary[];
  pve: Pve | null | undefined;
  lab: HomelabView | undefined;
  attention: AttentionItem[] | undefined;
};

export const RANK = { bad: 0, warn: 1, info: 2 };
export const TONE = { critical: "bad", warn: "warn", info: "info" } as const;

/** Whether a Proxmox or cluster node of this name is this machine. */
export const isNode = (h: HostSummary, node: string) =>
  [h.name, h.info?.hostname ?? ""].some((n) => n !== "" && shortName(n) === shortName(node));

// Items about a node carry its name, not the machine: its Proxmox storage, its place in the cluster.
const NODE_ITEM = /^(?:disk:pve|k3s-node|homelab:unchecked|backups-run-failed):([^:]+)/;
const nodeOf = (it: AttentionItem) => NODE_ITEM.exec(it.id)?.[1];

/** Everything on Home that is about this machine. */
export const aboutHost = (items: AttentionItem[], h: HostSummary): AttentionItem[] =>
  items.filter((it) => {
    const node = nodeOf(it);
    return it.host?.id === h.id || it.hosts?.includes(h.id) || (node !== undefined && isNode(h, node));
  });

// Loose ends in code stand with their project, a failed job in the queue. Security notices are read from their own list.
const ELSEWHERE = new Set(["uncommitted", "unpushed", "no-remote", "stale-thread", "agent-job-failed", "homelab-host"]);

// Read from its last report, so nothing to act on while it is off on purpose.
const LAST_REPORT = new Set([
  "daemon-outdated",
  "disk-full",
  "gpu-read-failed",
  "gpu-memory",
  "pi-throttled",
  "config-drift",
  "security",
]);

/** An item's title without the name of what its row is about. */
export const without = (name: string, title: string) => {
  if (!title.startsWith(`${name}: `)) return title.replace(` on ${name}`, "");
  const rest = title.slice(name.length + 2);
  return rest.charAt(0).toUpperCase() + rest.slice(1);
};

function said(it: AttentionItem, name: string): string {
  switch (it.kind) {
    case "host-silent":
      return it.detail;
    case "disk-full":
      return `${without(name, it.title)}, ${it.detail}`;
    case "pi-throttled":
      return it.severity === "info"
        ? "Was slowed down by power or heat since it started"
        : "Slowed down by power or heat";
    case "pi-security-updates":
      return "Security updates are waiting";
    default:
      return without(name, it.title);
  }
}

const offline = (status: string): Note => ({ kind: "node", tone: "bad", text: `Proxmox says it is ${status}` });

/** Several old daemons are one thing to do, above the list. */
export const oldTogether = (hosts: HostSummary[]) => hosts.filter((h) => h.outdated).length > 1;

/** Every machine once, with everything that is wrong with it: those of Overwatch, then Proxmox nodes without it. */
export function machines({ hosts, pve, lab, attention = [] }: Sources): Machine[] {
  const together = oldTogether(hosts);
  const note = (name: string) => (it: AttentionItem) => ({
    kind: it.kind,
    tone: TONE[it.severity],
    text: said(it, name),
  });
  const guests = pve?.guests.filter((g) => !g.template) ?? [];
  const own = hosts.map((h): Machine => {
    const facts: string[] = [];
    if (h.gpuPercent !== null) facts.push(`GPU ${percent(h.gpuPercent)}`);
    const unsure = h.online && h.cpuPercent === null;
    const node = pve?.nodes.find((n) => isNode(h, n.node)) ?? null;
    if (h.asleep) facts.push(`last seen ${relTime(h.lastSeenAt)}`);
    if (unsure) facts.push("its load and disks could not be read");
    if (h.updateRequested) facts.push("daemon update requested");
    else if (h.outdated && together) facts.push("old daemon");
    const notices = lab?.findings.filter((f) => f.host?.id === h.id && !f.acknowledged) ?? [];
    const [worst] = notices.map((f) => TONE[f.severity]).toSorted((a, b) => RANK[a] - RANK[b]);
    const needs: Note[] = [
      ...aboutHost(attention, h)
        .filter((it) => !ELSEWHERE.has(it.kind) && !(it.kind === "daemon-outdated" && (together || h.updateRequested)))
        .map(note(h.name)),
      ...(worst
        ? [
            {
              kind: "security",
              tone: worst,
              text: notices.length === 1 ? (notices[0]?.title ?? "") : plural(notices.length, "security notice"),
            },
          ]
        : []),
      // A machine that does not report either says so itself.
      ...(node && node.status !== "online" && h.online ? [offline(node.status)] : []),
    ];
    return {
      name: h.name,
      h,
      node,
      unsure,
      guests: guests.filter((g) => isNode(h, g.node)),
      needs: needs.filter((n) => !h.asleep || !LAST_REPORT.has(n.kind)).toSorted((a, b) => RANK[a.tone] - RANK[b.tone]),
      facts,
    };
  });
  const bare = (pve?.nodes ?? [])
    .filter((n) => !hosts.some((h) => isNode(h, n.node)))
    .map((n): Machine => {
      const needs = attention.filter((it) => nodeOf(it) === n.node).map(note(n.node));
      if (n.status !== "online") needs.push(offline(n.status));
      return {
        name: n.node,
        h: null,
        node: n,
        guests: guests.filter((g) => g.node === n.node),
        needs: needs.toSorted((a, b) => RANK[a.tone] - RANK[b.tone]),
        facts: n.status === "online" ? [`${n.maxcpu} cores`, bytes(n.maxmem), `on for ${uptime(n.uptime)}`] : [],
        unsure: false,
      };
    });
  const worst = ({ needs: [first] }: Machine) => (first ? RANK[first.tone] : 3);
  return [...own, ...bare].toSorted((a, b) => worst(a) - worst(b));
}

/** Null until the machines are in. `complete`: all sources were read, so the counts and "no problem found" hold. */
export function useMachines() {
  const hosts = useHosts();
  const pve = useProxmoxData();
  const k3s = useK3sData();
  const tailscale = useTailscaleData();
  const lab = useHomelab();
  const overview = useOverview();
  if (!hosts.data) return null;
  const list = machines({
    hosts: hosts.data.hosts,
    pve: pve.data,
    lab: lab.data,
    attention: overview.data?.attention,
  });
  const failed = [
    overview.isError ? "What Home knows about them could not be loaded." : null,
    lab.isError ? "Security notices could not be loaded." : null,
    unreadText("Proxmox", pve),
    unreadText("The cluster", k3s),
    unreadText("Tailscale", tailscale),
  ];
  return {
    list,
    needs: lab.data && overview.data ? list.filter((m) => m.needs.length > 0).length : undefined,
    complete:
      Boolean(lab.data && overview.data) && [pve, k3s, tailscale].every(settled) && failed.every((x) => x === null),
    failed,
  };
}

/** On the strip. Machines that wait to be let in, and old daemons, stand above the list and in no row. */
export function useMachineCount(): number {
  const all = useMachines();
  const waiting = useOverview().data?.attention.filter((i) => i.kind === "pairing-pending").length ?? 0;
  return (all?.needs ?? 0) + waiting + (all && oldTogether(all.list.flatMap((m) => m.h ?? [])) ? 1 : 0);
}
