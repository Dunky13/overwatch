import { useState } from "react";
import { Link } from "react-router";
import type { z } from "zod";
import type { Finding, GuestUpdateView, OpnsenseSnapshot, ProxmoxSnapshot } from "@overwatch/protocol";
import { ratioPercent } from "../format.ts";
import { updateSummary } from "../guestUpdates.ts";
import { Icon } from "../icons.tsx";
import { Badge, Empty } from "../ui.tsx";
import { backupState, staleBackup } from "./Backups.tsx";
import { MeterCell } from "./Hosts.tsx";
import { addressOf, type Guest } from "./HomelabGuest.tsx";

export function GuestList({
  guests,
  opn,
  updates,
  findings,
  backups,
}: {
  guests: Guest[];
  opn: z.infer<typeof OpnsenseSnapshot> | null;
  updates: GuestUpdateView[];
  findings: Finding[];
  backups: NonNullable<z.infer<typeof ProxmoxSnapshot>["backups"]>["guests"];
}) {
  const [query, setQuery] = useState("");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = guests
    .toSorted((a, b) => a.vmid - b.vmid)
    .map((g) => ({ g, ip: addressOf(g, opn) }))
    .filter(({ g, ip }) => {
      const vlan = g.config?.vlan ? `vlan ${g.config.vlan}` : "";
      const text = [g.name, g.vmid, g.node, g.type, g.status, ip ?? "", vlan, ...g.tags].join(" ").toLowerCase();
      return words.every((w) => text.includes(w));
    });
  const unsafe = new Set(backups.filter((b) => b.known && staleBackup(b.lastOkAt)).map((b) => b.vmid));
  // When it is true for all of them, it is one problem: said once, not on every row.
  const allUnsafe = guests.length > 1 && guests.every((g) => unsafe.has(g.vmid));
  return (
    <>
      {allUnsafe ? (
        <p className="banner banner-warn">
          <strong>None of these has a recent backup.</strong> <Link to="/homelab#backups">Backups</Link>
        </p>
      ) : null}
      <div className="list-tools">
        <input
          type="search"
          aria-label="Find a container"
          placeholder="Find by name, ID, IP or node"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="muted small" role="status">
          {query
            ? `${rows.length} of ${guests.length}`
            : `${guests.filter((g) => g.status === "running").length} of ${guests.length} running`}
        </span>
      </div>
      {rows.length === 0 ? (
        <Empty title={guests.length === 0 ? "No containers yet" : `Nothing matches "${query}"`} />
      ) : (
        <ul className="rows">
          {rows.map(({ g, ip }) => {
            const up = g.status === "running";
            const u = updates.find((x) => x.vmid === g.vmid);
            const packages = u ? updateSummary(u) : null;
            const notices = findings.filter((f) => !f.acknowledged && f.vmid === g.vmid).length;
            const backup = backups.find((b) => b.vmid === g.vmid);
            const problem = backup ? backupState(backup).problem : null;
            // "No recent backup" is said above when it goes for all; a failed attempt is news of its own.
            const flagged = allUnsafe && problem !== "Backup failed" ? null : problem;
            return (
              <li key={g.vmid} className="row guest-row">
                <Link to={`/homelab/guests/${g.vmid}`} className="row-link">
                  <span className="row-main">
                    <strong>{g.name}</strong>
                    <span className="muted small">
                      {[`${g.type === "lxc" ? "LXC" : "VM"} ${g.vmid}`, g.node, ip].filter(Boolean).join(" · ")}
                    </span>
                    {packages || u?.appUpdate || notices || flagged ? (
                      <span className="small guest-notes">
                        {packages ? <Badge tone={u?.os?.security ? "warn" : "info"}>{packages}</Badge> : null}
                        {u?.appUpdate ? (
                          <Badge tone="info">
                            {u.app?.slug} {u.latest?.version}
                          </Badge>
                        ) : null}
                        {flagged ? <Badge tone="warn">{flagged}</Badge> : null}
                        {notices ? (
                          <Badge tone="warn">
                            {notices === 1 ? "1 security notice" : `${notices} security notices`}
                          </Badge>
                        ) : null}
                      </span>
                    ) : null}
                  </span>
                  <span className={`row-status st-${up ? "ok" : "not-configured"}`}>
                    <i aria-hidden="true" />
                    {up ? "Running" : g.status}
                  </span>
                  <span className="row-bars">
                    {up ? (
                      <>
                        <MeterCell name="CPU" value={g.cpu * 100} label={`${g.name} CPU`} />
                        {g.maxmem > 0 ? (
                          <MeterCell name="Mem" value={ratioPercent(g.mem, g.maxmem)} label={`${g.name} memory`} />
                        ) : null}
                      </>
                    ) : null}
                  </span>
                  <Icon name="chevron" size={12} />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
