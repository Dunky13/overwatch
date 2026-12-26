import type { z } from "zod";
import { BACKUP_STALE_DAYS, type ProxmoxSnapshot } from "@overwatch/protocol";
import type { Do } from "./containers.ts";
import { relTime } from "./format.ts";
import type { Tone } from "./ui.tsx";

type Snap = z.infer<typeof ProxmoxSnapshot>;
const DAY_MS = 86_400_000;

export const staleBackup = (iso: string | null, now = Date.now()): boolean =>
  !iso || now - Date.parse(iso) > BACKUP_STALE_DAYS * DAY_MS;

export type BackupInfo = NonNullable<Snap["backups"]>["guests"][number];
/** How one container's backup is doing, and the words for it when it is not fine. As serious as Home says it is. */
export function backupState(b: BackupInfo, now = Date.now()): { tone: Tone; problem: string | null } {
  if (b.lastAttempt && !b.lastAttempt.ok) return { tone: "warn", problem: "Backup failed" };
  if (!b.lastOkAt && !b.known) return { tone: "muted", problem: null };
  if (!b.lastOkAt) return { tone: "warn", problem: "No backup" };
  if (staleBackup(b.lastOkAt, now)) return { tone: "warn", problem: "Backup is old" };
  if (b.job === "disabled") return { tone: "warn", problem: "Backup job is off" };
  if (b.job === "none") return { tone: "warn", problem: "In no backup job" };
  if (!b.known || b.job === "unknown") return { tone: "muted", problem: null };
  return { tone: "ok", problem: null };
}

const JOB_TEXT = {
  enabled: "in a scheduled job",
  disabled: "its scheduled job is switched off",
  none: "in no scheduled job",
  unknown: "scheduled job not known",
} as const;

/** What is known about one container's backup, in words. */
export const backupText = (b: BackupInfo): string =>
  [
    b.lastAttempt && !b.lastAttempt.ok ? `The backup ${relTime(b.lastAttempt.at)} failed. ` : "",
    b.lastOkAt
      ? `${b.lastAttempt && !b.lastAttempt.ok ? "The last good one was" : "Last backup"} ${relTime(b.lastOkAt)}${b.lastOkStorage ? ` to ${b.lastOkStorage}` : ""}`
      : b.known
        ? "Never backed up, as far as Proxmox remembers"
        : "Part of the backup history could not be read",
    `, ${JOB_TEXT[b.job]}`,
    b.lastOkAt && !b.known ? ". The history is incomplete" : "",
  ].join("");

/** The one thing to do about it. Null when there is nothing to do, or when Overwatch cannot choose or would refuse. */
export function backupFix(b: BackupInfo, p: Snap): Do | null {
  const jobs = p.backups?.jobs ?? [];
  const node = p.guests.find((g) => g.vmid === b.vmid)?.node;
  const [open, ...others] = jobs.filter((j) => j.enabled && !j.ownPick && (j.node === null || j.node === node));
  // The hub sends it to the storage of its job, else to that of its last good backup. Without either it refuses.
  const now: Do | null =
    b.lastOkStorage || jobs.some((j) => j.storage && j.vmids.includes(b.vmid))
      ? { verb: "Back up now", actionId: "proxmox.backup-now", input: { vmid: b.vmid } }
      : null;
  if (b.lastAttempt?.ok === false && now) return now;
  if (b.job === "none" && open && others.length === 0)
    return {
      verb: "Add to backups",
      actionId: "proxmox.backup-job",
      input: { jobId: open.id, addVmids: [b.vmid] },
    };
  const off = b.job === "disabled" ? jobs.find((j) => !j.enabled && j.vmids.includes(b.vmid)) : undefined;
  if (off)
    return {
      verb: "Switch its job on",
      actionId: "proxmox.backup-job",
      input: { jobId: off.id, enable: true },
    };
  return b.known && staleBackup(b.lastOkAt) ? now : null;
}

// Proxmox calls every day at three "03:00"; its other forms stay as they are.
export const when = (schedule: string | null) =>
  schedule === null ? "no schedule" : /^\d{1,2}:\d{2}$/.test(schedule) ? `every day at ${schedule}` : schedule;

type Job = NonNullable<Snap["backups"]>["jobs"][number];
/**
 * The one change after which every container is backed up: a job that runs already if there is one, else the biggest. Null when
 * nothing is missing or no job can take what is. VMs are only named: one can be the very NAS the backups go to.
 */
export function coverAll(jobs: Job[], all: Snap["guests"]): { job: Job; add: number[]; vmsLeft: string[] } | null {
  const guests = all.filter((g) => !g.template);
  const covered = new Set(jobs.filter((j) => j.enabled).flatMap((j) => j.vmids));
  for (const job of jobs.toSorted((x, y) => Number(y.enabled) - Number(x.enabled) || y.vmids.length - x.vmids.length)) {
    const left = guests.filter((g) => !covered.has(g.vmid) && !job.vmids.includes(g.vmid));
    const add = left.filter((g) => g.type === "lxc");
    if (job.enabled && add.length === 0) return null;
    if (add.length > 0 && (job.ownPick || (job.node !== null && add.some((g) => g.node !== job.node)))) continue;
    return { job, add: add.map((g) => g.vmid), vmsLeft: left.filter((g) => g.type === "qemu").map((g) => g.name) };
  }
  return null;
}

/** Nobody can say whether it has a backup. A recent one is a backup, also when the rest of its history is not known. */
export const backupUnknown = (b: BackupInfo): boolean => !b.lastOkAt && backupState(b).problem === null;

export const noJobRuns = (p: Snap): boolean =>
  Boolean(p.backups?.guests.length) && !p.backups?.jobs.some((j) => j.enabled);

/** No job runs, or no container has a recent backup: one problem, so it is said once and not on every row. */
export function saidOnce(p: Snap): boolean {
  const guests = p.backups?.guests ?? [];
  return noJobRuns(p) || (guests.length > 1 && guests.every((g) => g.known && staleBackup(g.lastOkAt)));
}

/** The button on its row in a list. The banner above the list has the one that solves it for all of them. */
export function rowBackupFix(b: BackupInfo, p: Snap): Do | null {
  const fix = backupFix(b, p);
  if (b.lastAttempt?.ok === false && fix?.actionId === "proxmox.backup-now") return fix;
  return saidOnce(p) || coverAll(p.backups?.jobs ?? [], p.guests)?.add.includes(b.vmid) ? null : fix;
}
