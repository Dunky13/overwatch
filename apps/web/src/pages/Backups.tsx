import { useState } from "react";
import { Link } from "react-router";
import type { z } from "zod";
import { BACKUP_STALE_DAYS, backupsWorstFirst, type ProxmoxSnapshot } from "@overwatch/protocol";
import { absTime } from "../format.ts";
import { HostLink } from "../links.tsx";
import { PlanButton } from "../planButton.tsx";
import { Badge, Empty, Section, Time, type Tone } from "../ui.tsx";

type Snap = z.infer<typeof ProxmoxSnapshot>;
const SHOWN = 10;
const DAY_MS = 86_400_000;

export const staleBackup = (iso: string | null, now = Date.now()): boolean =>
  !iso || now - Date.parse(iso) > BACKUP_STALE_DAYS * DAY_MS;

type BackupInfo = NonNullable<Snap["backups"]>["guests"][number];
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
  enabled: "in a job",
  disabled: "its job is switched off",
  none: "in no job",
  unknown: "job not known",
} as const;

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

export function BackupsSection({ p, now = new Date() }: { p: Snap; now?: Date }) {
  const [all, setAll] = useState(false);
  const b = p.backups;
  const names = new Map(p.guests.map((g) => [g.vmid, g]));
  const stale = (iso: string | null) => staleBackup(iso, now.getTime());
  const guests = b ? backupsWorstFirst(b.guests) : [];
  const plan = b ? coverAll(b.jobs, p.guests) : null;
  const allOff = b !== undefined && b.jobs.length > 0 && b.jobs.every((j) => !j.enabled);
  const shown = all ? guests : guests.slice(0, SHOWN);
  const jobs = b ? (
    <ul className="rows" aria-label="Backup jobs">
      {b.jobs.map((j) => (
        <li key={j.id} className="row pair-row">
          <span className="row-main">
            <strong>To {j.storage ?? "no storage"}</strong>
            <span className="muted small">
              {j.vmids.length} {j.vmids.length === 1 ? "container" : "containers"}
              {`, ${when(j.schedule)}`} · <span className="mono">{j.id}</span>
            </span>
          </span>
          <span className="pair-end">
            <Badge tone={j.enabled ? "ok" : allOff ? "bad" : "warn"}>{j.enabled ? "On" : "Switched off"}</Badge>
            {j.enabled ? null : (
              <PlanButton
                actionId="proxmox.backup-job"
                input={{ jobId: j.id, enable: true }}
                label={`Switch on ${j.id}`}
              >
                Switch on
              </PlanButton>
            )}
            {j.enabled && j.nextRunAt ? (
              <span className="muted small">
                next run <Time iso={j.nextRunAt} />
              </span>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
  ) : null;
  return (
    <Section
      title="Backup jobs"
      aside={
        b?.historySince ? (
          <span className="muted small" title={absTime(b.historySince)}>
            Proxmox task history from {new Date(b.historySince).toLocaleDateString(undefined, { dateStyle: "medium" })}
          </span>
        ) : undefined
      }
    >
      {!b ? (
        p.backupsError ? (
          <Empty title="Backup status unavailable">{p.backupsError}</Empty>
        ) : (
          <Empty title="Waiting for the next Proxmox poll">Backup status is read with the rest of Proxmox.</Empty>
        )
      ) : (
        <>
          {b.errors.length > 0 ? (
            <p className="muted small" role="note">
              Incomplete: {b.errors.join("; ")}.
            </p>
          ) : null}
          {plan ? (
            <div className={`banner banner-act ${allOff ? "banner-bad" : "banner-warn"}`}>
              <span>
                <strong>
                  {allOff
                    ? "Nothing is backed up now."
                    : `${plan.add.length} ${plan.add.length === 1 ? "container is" : "containers are"} not backed up.`}
                </strong>{" "}
                {plan.job.enabled
                  ? `The button adds ${plan.add.length === 1 ? "it" : "them"} to the backup`
                  : `The button has Proxmox back up ${plan.job.vmids.length + plan.add.length} containers and VMs`}{" "}
                {when(plan.job.schedule)}, to {plan.job.storage ?? "its default storage"}.
                {plan.vmsLeft.length > 0 ? ` Not in it: ${plan.vmsLeft.join(", ")} (VMs, add them in Proxmox).` : ""}
              </span>
              <PlanButton
                className="btn btn-primary"
                actionId="proxmox.backup-job"
                input={{ jobId: plan.job.id, enable: !plan.job.enabled, addVmids: plan.add }}
              >
                Back up all containers
              </PlanButton>
            </div>
          ) : b.guests.some((g) => g.job === "none") && b.jobs.length > 0 ? (
            <p className="banner banner-warn" role="note">
              Some containers or VMs are in no job, and no job here can take them all. Add them in Proxmox.
            </p>
          ) : null}
          {b.jobs.length === 0 ? (
            <Empty title="No backup jobs">Create one under Datacenter, Backup in Proxmox.</Empty>
          ) : plan ? (
            <details className="drill">
              <summary>
                {b.jobs.length === 1 ? "The job" : `The ${b.jobs.length} jobs`} in Proxmox, to change one by hand
              </summary>
              {jobs}
            </details>
          ) : (
            jobs
          )}
          <h3>Last backup of each container</h3>
          <ul className="rows" aria-label="Last backup of each container">
            {shown.map((g) => {
              const guest = names.get(g.vmid);
              const failed = g.lastAttempt && !g.lastAttempt.ok ? g.lastAttempt : null;
              return (
                <li key={g.vmid} className="row pair-row">
                  <span className="row-main">
                    <strong>
                      {guest ? (
                        <Link className="row-open" to={`/homelab/guests/${g.vmid}`}>
                          {guest.name}
                        </Link>
                      ) : (
                        `ID ${g.vmid}`
                      )}
                    </strong>
                    <span className="muted small">
                      {guest ? (
                        <>
                          {guest.type === "lxc" ? "LXC" : "VM"} {g.vmid} on{" "}
                          <HostLink name={guest.node}>{guest.node}</HostLink> ·{" "}
                        </>
                      ) : null}
                      {JOB_TEXT[g.job]}
                    </span>
                  </span>
                  <span className="pair-end">
                    {g.lastOkAt ? (
                      <Badge tone={stale(g.lastOkAt) ? "warn" : "ok"}>
                        <Time iso={g.lastOkAt} />
                      </Badge>
                    ) : !g.known ? (
                      <Badge tone="muted">Not known</Badge>
                    ) : (
                      <Badge tone="warn">Never</Badge>
                    )}
                    {failed ? (
                      <Badge tone="warn">
                        failed <Time iso={failed.at} />
                      </Badge>
                    ) : null}
                    {g.lastOkStorage ? <span className="muted small">to {g.lastOkStorage}</span> : null}
                    {g.lastOkAt && !g.known ? <span className="muted small">history incomplete</span> : null}
                  </span>
                </li>
              );
            })}
          </ul>
          {guests.length > SHOWN ? (
            <button type="button" className="linkish attn-more" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? "Show fewer" : `Show ${guests.length - SHOWN} more`}
            </button>
          ) : null}
        </>
      )}
    </Section>
  );
}
