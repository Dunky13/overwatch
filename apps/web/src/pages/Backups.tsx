import type { z } from "zod";
import { backupsWorstFirst, type ProxmoxSnapshot } from "@overwatch/protocol";
import {
  type BackupInfo,
  backupFix,
  backupState,
  backupText,
  backupUnknown,
  coverAll,
  noJobRuns,
  rowBackupFix,
  saidOnce,
  when,
} from "../backups.ts";
import { ContainerRow, DoButton } from "../containerRow.tsx";
import { absTime } from "../format.ts";
import { PlanButton } from "../planButton.tsx";
import { Badge, Empty, Section, Time } from "../ui.tsx";

type Snap = z.infer<typeof ProxmoxSnapshot>;

/** What is wrong with the backups as a whole, and the one button that solves it. */
export function BackupBanner({ p }: { p: Snap }) {
  const b = p.backups;
  if (!b) return null;
  const plan = coverAll(b.jobs, p.guests);
  const allOff = noJobRuns(p);
  if (plan)
    return (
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
    );
  const loose = b.jobs.length > 0 && b.guests.some((g) => g.job === "none" && backupFix(g, p) === null);
  return saidOnce(p) || loose ? (
    <p className={`banner ${allOff ? "banner-bad" : "banner-warn"}`} role="note">
      {saidOnce(p) ? (
        <strong>{allOff ? "Nothing is backed up now." : "None of these has a recent backup."}</strong>
      ) : null}{" "}
      {b.jobs.length === 0 && allOff ? "There is no backup job. Create one under Datacenter, Backup in Proxmox." : null}
      {loose ? "Some containers or VMs are in no job, and no job here can take them all. Add them in Proxmox." : null}
    </p>
  ) : null;
}

export function BackupsSection({ p }: { p: Snap }) {
  const b = p.backups;
  if (!b)
    return p.backupsError ? (
      <Empty title="Backup status unavailable">{p.backupsError}</Empty>
    ) : (
      <Empty title="Waiting for the next Proxmox poll">Backup status is read with the rest of Proxmox.</Empty>
    );
  const names = new Map(p.guests.map((g) => [g.vmid, g]));
  const list = backupsWorstFirst(b.guests);
  const trouble = list.filter((g) => backupState(g).problem !== null);
  const unknown = list.filter(backupUnknown);
  const good = list.filter((g) => backupState(g).problem === null && !backupUnknown(g));
  const allOff = noJobRuns(p);
  const jobs = (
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
  );
  const row = (g: BackupInfo) => {
    const guest = names.get(g.vmid);
    const { tone, problem } = backupState(g);
    const fix = problem ? rowBackupFix(g, p) : null;
    const name = guest?.name ?? `ID ${g.vmid}`;
    return (
      <ContainerRow key={g.vmid} vmid={g.vmid} name={name} guest={guest} tone={tone} lines={[backupText(g)]}>
        {fix ? <DoButton fix={fix} name={name} primary /> : null}
      </ContainerRow>
    );
  };
  return (
    <>
      {b.errors.length > 0 ? (
        <p className="muted small" role="note">
          Incomplete: {b.errors.join("; ")}.
        </p>
      ) : null}
      <BackupBanner p={p} />
      {trouble.length > 0 ? (
        <ul className="rows" aria-label="Containers with backup trouble">
          {trouble.map(row)}
        </ul>
      ) : good.length > 0 && unknown.length === 0 && b.errors.length === 0 ? (
        <Empty title="Every container has a recent backup" />
      ) : null}
      {unknown.length > 0 ? (
        <Section title={`Not known (${unknown.length})`}>
          <ul className="rows">{unknown.map(row)}</ul>
        </Section>
      ) : null}
      {good.length > 0 ? (
        <details className="drill">
          <summary>Recent backup ({good.length})</summary>
          <ul className="rows">{good.map(row)}</ul>
        </details>
      ) : null}
      <Section
        title="Backup jobs"
        aside={
          b.historySince ? (
            <span className="muted small" title={absTime(b.historySince)}>
              Proxmox task history from{" "}
              {new Date(b.historySince).toLocaleDateString(undefined, { dateStyle: "medium" })}
            </span>
          ) : undefined
        }
      >
        {b.jobs.length === 0 ? (
          <Empty title="No backup jobs">Create one under Datacenter, Backup in Proxmox.</Empty>
        ) : coverAll(b.jobs, p.guests) ? (
          <details className="drill">
            <summary>
              {b.jobs.length === 1 ? "The job" : `The ${b.jobs.length} jobs`} in Proxmox, to change one by hand
            </summary>
            {jobs}
          </details>
        ) : (
          jobs
        )}
      </Section>
    </>
  );
}
