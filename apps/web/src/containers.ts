import type { z } from "zod";
import type { AlignFix, AttentionItem, HomelabView, ProxmoxSnapshot } from "@overwatch/protocol";
import { backupState, backupText, backupUnknown, rowBackupFix, saidOnce } from "./backups.ts";
import { ratioPercent, relTime } from "./format.ts";
import { needsLook, oldCheck, staleLists, updateSummary } from "./guestUpdates.ts";
import { useProxmoxData } from "./integrations.ts";
import { useHomelab, useOverview } from "./queries.ts";
import type { Tone } from "./ui.tsx";

type Pve = z.infer<typeof ProxmoxSnapshot>;
type Guest = Pve["guests"][number];

export const FIX_LABEL: Record<AlignFix["kind"], string> = {
  "add-reservation": "Add a reservation",
  "rename-reservation": "Rename the reservation",
  "delete-reservation": "Delete the reservation",
  "set-network": "Correct the network",
  "route-off": "Switch the route off",
  "route-on": "Switch the route on",
  "delete-route": "Delete the route",
  "delete-hostname": "Delete the hostname",
  apply: "Apply again",
};

/** What a button on the row plans. */
export type Do = { verb: string; actionId: string; input: unknown };
/** One thing about a container that asks for you, as serious as Home says it is. */
export type Need = { tone: "bad" | "warn" | "info"; text: string; fix: Do | null; advice?: string };
export type ContainerInfo = {
  g: Guest;
  /** Worst first. */
  needs: Need[];
  /** Worth knowing, and nothing to do about it now. */
  facts: string[];
  /** Something about it was not checked, so it may not be called fine. */
  unsure: boolean;
};
type Sources = { p: Pve; lab: HomelabView | undefined; attention: AttentionItem[] | undefined };

const RANK = { bad: 0, warn: 1, info: 2 };
const TONE = { critical: "bad", warn: "warn", info: "info" } as const;

/** The hub refuses to update a container this full. */
const noRoom = (g: Guest) => g.maxdisk > 0 && g.maxdisk - g.disk < 500e6 && g.disk / g.maxdisk > 0.7;

/** What only the hub can tell about a container: that it ran yesterday, and that its disk is too full. */
export function fromHome(attention: AttentionItem[] | undefined, g: Guest): Need[] {
  const start: Do = { verb: "Start", actionId: "proxmox.power", input: { vmid: g.vmid, op: "start" } };
  const list = attention ?? [];
  // Of a container whose state is not known, nobody can say that it stopped.
  const stopped = g.status === "stopped" && list.find((i) => i.id === `guest-stopped:${g.vmid}`);
  const disk = list.flatMap((i) => i.parts ?? []).find((x) => x.id === `guest-disk:${g.vmid}`);
  return [
    ...(stopped
      ? [
          {
            tone: TONE[stopped.severity],
            text: "It ran yesterday, and does not now",
            fix: start,
            advice: "Start it, or leave it off if you stopped it yourself.",
          },
        ]
      : []),
    ...(disk
      ? [
          {
            tone: TONE[disk.severity],
            text: `Its disk is ${Math.round(ratioPercent(g.disk, g.maxdisk))}% full, ${disk.detail}`,
            fix: null,
            advice: "Make room in it, or give it a bigger disk in Proxmox.",
          },
        ]
      : []),
  ];
}

export function containerInfo(g: Guest, { p, lab, attention }: Sources): ContainerInfo {
  const up = g.status === "running";
  const needs = fromHome(attention, g);
  const facts: string[] = [];
  let unsure = !lab || !p.backups;

  if (!up && g.status !== "stopped")
    needs.push({ tone: "warn", text: `Its state is not known. Is ${g.node} online?`, fix: null });

  const b = p.backups?.guests.find((x) => x.vmid === g.vmid);
  if (b) {
    const { problem } = backupState(b);
    // What goes for all of them stands above the list; a failed attempt is news of its own.
    if (problem && problem !== "Backup failed" && saidOnce(p)) {
      unsure = true;
      facts.push(backupText(b));
    } else if (problem) needs.push({ tone: "warn", text: backupText(b), fix: rowBackupFix(b, p) });
    else if (b.lastOkAt) facts.push(`Backed up ${relTime(b.lastOkAt)}`);
    if (!b.known || b.job === "unknown") {
      unsure = true;
      facts.push("its backups are only partly known");
    }
  } else if (p.backups) {
    unsure = true;
    facts.push("its backups are not known");
  }

  const u = lab?.updates.guests.find((x) => x.vmid === g.vmid);
  if (u) {
    const packages = updateSummary(u);
    const update = (scope: "os" | "app"): Do | null =>
      up && !noRoom(g)
        ? {
            verb: scope === "os" ? "Update packages" : "Update app",
            actionId: "guest.update",
            input: { vmids: [g.vmid], scope },
          }
        : null;
    if (u.error) needs.push({ tone: "warn", text: `Could not check for updates: ${u.error}`, fix: null });
    if (u.os?.security && packages) needs.push({ tone: "warn", text: `${packages} waiting`, fix: update("os") });
    else if (packages) facts.push(`${packages} waiting`);
    if (u.appUpdate)
      needs.push({ tone: "info", text: `${u.app?.slug} ${u.latest?.version} is out`, fix: update("app") });
    if (staleLists(u)) {
      unsure = true;
      facts.push("its package list is old, so more updates may be waiting");
    }
    if (!u.os || (u.app && !u.latest)) {
      unsure = true;
      facts.push(u.os ? "the latest version of its app is not known" : "its packages cannot be read");
    }
    if (oldCheck(u)) {
      unsure = true;
      facts.push(`updates last checked ${relTime(u.checkedAt)}`);
    }
  } else if (lab) {
    unsure = true;
    facts.push(
      g.type === "qemu"
        ? "updates of a VM are not checked"
        : up
          ? "updates not checked"
          : "updates not checked while it is off",
    );
  }

  const wrong = lab?.alignment.guests.find((x) => x.vmid === g.vmid)?.problems ?? [];
  if (wrong.length > 0) {
    // Only what neither deletes nor restarts gets a button here.
    const fixes = wrong.flatMap((x) => (x.fix && x.effect === "none" ? [x.fix] : []));
    const [one] = fixes;
    needs.push({
      tone: "info",
      text: `Address trouble: ${wrong.map((x) => x.title).join(", ")}`,
      fix: one
        ? {
            verb: fixes.length === 1 ? FIX_LABEL[one.kind] : `Fix ${fixes.length} of these`,
            actionId: "homelab.align",
            input: { fixes },
          }
        : null,
    });
  }

  const notices = lab?.findings.filter((f) => f.vmid === g.vmid && !f.acknowledged) ?? [];
  const [notice] = notices.toSorted((x, y) => RANK[TONE[x.severity]] - RANK[TONE[y.severity]]);
  if (notice)
    needs.push({
      tone: TONE[notice.severity],
      text: notices.length === 1 ? notice.title : `${notices.length} security notices`,
      fix: null,
    });
  return { g, needs: needs.toSorted((x, y) => RANK[x.tone] - RANK[y.tone]), facts, unsure };
}

const worst = ({ needs: [first] }: ContainerInfo) => (first ? RANK[first.tone] : 3);
export const containers = (s: Sources): ContainerInfo[] =>
  s.p.guests
    .filter((g) => !g.template)
    .map((g) => containerInfo(g, s))
    .toSorted((a, b) => worst(a) - worst(b) || a.g.vmid - b.g.vmid);

export type Filter = "all" | "needs" | "updates" | "backups" | "alignment";
/** How many each filter shows. Undefined where the answer is not in yet. */
export function filterCounts({ p, lab, attention }: Partial<Sources>): Record<Filter, number | undefined> {
  const list = p ? containers({ p, lab, attention }) : undefined;
  const a = lab?.alignment;
  return {
    all: list?.length,
    // Counted from part of the sources it would be too low.
    needs: lab && attention ? list?.filter((c) => c.needs.length > 0).length : undefined,
    updates: lab?.updates.guests.filter(needsLook).length,
    backups: p?.backups?.guests.filter((b) => backupState(b).problem !== null || backupUnknown(b)).length,
    alignment: a && a.guests.filter((g) => g.problems.length > 0).length + a.leftovers.length,
  };
}

/** On the strip. What goes for all of them is one thing that needs you, and in no row. */
export function useNeedsCount(): number {
  const p = useProxmoxData().data;
  return (useFilterCounts().needs ?? 0) + (p && saidOnce(p) ? 1 : 0);
}

export function useFilterCounts(): Record<Filter, number | undefined> {
  const p = useProxmoxData().data ?? undefined;
  return filterCounts({ p, lab: useHomelab().data, attention: useOverview().data?.attention });
}

export const toneOf = (c: ContainerInfo): Tone => c.needs[0]?.tone ?? (c.unsure ? "muted" : "ok");
