import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import type { z } from "zod";
import { BACKUP_STALE_DAYS, backupsWorstFirst, type ProxmoxSnapshot } from "@overwatch/protocol";
import { absTime } from "../format.ts";
import { Badge, Empty, Section, Time } from "../ui.tsx";

type Snap = z.infer<typeof ProxmoxSnapshot>;
const SHOWN = 10;
const DAY_MS = 86_400_000;

const JOB_TONE = { enabled: "ok", disabled: "bad", none: "warn", unknown: "muted" } as const;

export function BackupsSection({ p, now = new Date() }: { p: Snap; now?: Date }) {
  const { hash } = useLocation();
  const [all, setAll] = useState(false);
  // Attention items link to /homelab#backups; the section renders after the data loads, so scroll once it exists.
  useEffect(() => {
    if (hash === "#backups") document.getElementById("backups")?.scrollIntoView({ block: "start" });
  }, [hash]);
  const b = p.backups;
  const names = new Map(p.guests.map((g) => [g.vmid, g]));
  const stale = (iso: string | null) => !iso || now.getTime() - Date.parse(iso) > BACKUP_STALE_DAYS * DAY_MS;
  const guests = b ? backupsWorstFirst(b.guests) : [];
  const shown = all ? guests : guests.slice(0, SHOWN);
  return (
    <Section
      id="backups"
      title="Backups"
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
          {b.jobs.length === 0 ? (
            <Empty title="No backup jobs">Create one under Datacenter, Backup in Proxmox.</Empty>
          ) : (
            <table className="rtable" aria-label="Backup jobs">
              <thead>
                <tr>
                  <th scope="col">Job</th>
                  <th scope="col">State</th>
                  <th scope="col">Schedule</th>
                  <th scope="col">Guests</th>
                  <th scope="col">Next run</th>
                </tr>
              </thead>
              <tbody>
                {b.jobs.map((j) => (
                  <tr key={j.id}>
                    <th scope="row" data-label="Job">
                      {j.storage ?? "no storage"}
                      <span className="muted small block mono">{j.id}</span>
                    </th>
                    <td data-label="State">
                      <Badge tone={j.enabled ? "ok" : "bad"}>{j.enabled ? "enabled" : "disabled"}</Badge>
                    </td>
                    <td data-label="Schedule" className="mono">
                      {j.schedule ?? "n/a"}
                    </td>
                    <td data-label="Guests" className="mono">
                      {j.vmids.length}
                    </td>
                    <td data-label="Next run">
                      {j.enabled && j.nextRunAt ? <Time iso={j.nextRunAt} /> : <span className="muted">n/a</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <table className="rtable backups-guests" aria-label="Backup state per guest">
            <thead>
              <tr>
                <th scope="col">Guest</th>
                <th scope="col">Last backup</th>
                <th scope="col">Last attempt</th>
                <th scope="col">In a job</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((g) => {
                const guest = names.get(g.vmid);
                return (
                  <tr key={g.vmid}>
                    <th scope="row" data-label="Guest">
                      {guest?.name ?? g.vmid}
                      <span className="muted small block">
                        {guest ? `${guest.type === "lxc" ? "LXC" : "VM"} ${g.vmid} on ${guest.node}` : `vmid ${g.vmid}`}
                      </span>
                    </th>
                    <td data-label="Last backup">
                      {g.lastOkAt ? (
                        <>
                          <Badge tone={stale(g.lastOkAt) ? "warn" : "ok"}>
                            <Time iso={g.lastOkAt} />
                          </Badge>
                          {g.lastOkStorage ? <span className="muted small block">to {g.lastOkStorage}</span> : null}
                          {g.known ? null : <span className="muted small block">history incomplete</span>}
                        </>
                      ) : !g.known ? (
                        <Badge tone="muted">unknown</Badge>
                      ) : (
                        <Badge tone="bad">none in history</Badge>
                      )}
                    </td>
                    <td data-label="Last attempt">
                      {g.lastAttempt ? (
                        <>
                          <Badge tone={g.lastAttempt.ok ? "ok" : "bad"}>
                            {g.lastAttempt.ok ? "succeeded" : "failed"}
                          </Badge>
                          <span className="muted small block">
                            <Time iso={g.lastAttempt.at} />
                          </span>
                        </>
                      ) : (
                        <span className="muted">n/a</span>
                      )}
                    </td>
                    <td data-label="In a job">
                      <Badge tone={JOB_TONE[g.job]}>{g.job === "none" ? "no job" : g.job}</Badge>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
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
