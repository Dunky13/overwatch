import { useState } from "react";
import type { z } from "zod";
import type { HostRole, PairingView, UnmonitoredItem } from "@overwatch/protocol";
import { errorMessage } from "./api.ts";
import { useApprovePairing, useDismissUnmonitored, usePairings, useRejectPairing, useUnmonitored } from "./queries.ts";
import { useToast } from "./toast.tsx";
import { Async, Badge, CopyButton, Empty, Section } from "./ui.tsx";

type Role = z.infer<typeof HostRole>;
export const ROLES: Role[] = ["workstation", "server", "pve", "pi", "k3s"];

// "482193" -> "482 193"
export const formatCode = (code: string): string => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

const ageText = (sec: number): string =>
  sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m` : `${Math.floor(sec / 3600)}h`;

export function RoleChips({ value, onChange, label }: { value: Role[]; onChange: (r: Role[]) => void; label: string }) {
  return (
    <div className="role-chips" role="group" aria-label={label}>
      {ROLES.map((r) => (
        <button
          key={r}
          type="button"
          className="chip chip-toggle"
          aria-pressed={value.includes(r)}
          onClick={() => onChange(value.includes(r) ? value.filter((x) => x !== r) : [...value, r])}
        >
          {r}
        </button>
      ))}
    </div>
  );
}

export function PairingCard({ p }: { p: z.infer<typeof PairingView> }) {
  const [roles, setRoles] = useState<Role[]>(p.suggestedRoles);
  const [executor, setExecutor] = useState(false);
  const isPve = roles.includes("pve");
  const approve = useApprovePairing();
  const reject = useRejectPairing();
  const toast = useToast();
  const err = approve.error ?? reject.error;
  return (
    <li className="pairing" aria-label={`Pairing request from ${p.hostname}`}>
      <div className="pairing-code">
        <span className="pairing-digits mono" aria-label={`Code ${p.code.split("").join(" ")}`}>
          {formatCode(p.code)}
        </span>
        <span className="muted small">Check this matches the code on the machine.</span>
      </div>
      <div className="pairing-body">
        <strong>{p.hostname}</strong>
        <span className="muted small">
          {p.os} {p.osVersion}, {p.model ?? p.arch}, from <span className="mono">{p.sourceIp}</span>,{" "}
          {ageText(p.ageSec)} ago
        </span>
        <RoleChips value={roles} onChange={setRoles} label={`Roles for ${p.hostname}`} />
        {isPve ? (
          <label className="check">
            <input type="checkbox" checked={executor} onChange={(e) => setExecutor(e.target.checked)} /> Executor (runs
            install jobs on this Proxmox server)
          </label>
        ) : null}
        {err ? (
          <p className="banner banner-bad" role="alert">
            {errorMessage(err)}
          </p>
        ) : null}
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={approve.isPending || reject.isPending}
            onClick={() =>
              approve.mutate(
                { id: p.id, roles, ...(isPve ? { executor } : {}) },
                { onSuccess: (r) => toast(`${r.name} approved. It starts reporting within a minute.`) },
              )
            }
          >
            Approve
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={approve.isPending || reject.isPending}
            onClick={() => reject.mutate(p.id, { onSuccess: () => toast(`Rejected ${p.hostname}.`) })}
          >
            Reject
          </button>
        </div>
      </div>
    </li>
  );
}

export function PairingList({ pairings }: { pairings: z.infer<typeof PairingView>[] }) {
  if (pairings.length === 0) return null;
  return (
    <ul className="pairings" aria-label="Machines waiting for approval">
      {pairings.map((p) => (
        <PairingCard key={p.id} p={p} />
      ))}
    </ul>
  );
}

// Live "Discovered" strip: renders nothing when nothing is waiting, so it can sit above any page.
export function DiscoveredStrip() {
  const q = usePairings();
  if (!q.data || q.data.pairings.length === 0) return null;
  return (
    <Section title={`Discovered (${q.data.pairings.length})`}>
      <PairingList pairings={q.data.pairings} />
    </Section>
  );
}

const SOURCE_LABEL = { tailscale: "Tailscale", kea: "DHCP (Kea)", proxmox: "Proxmox" } as const;

function UnmonitoredRow({ item }: { item: z.infer<typeof UnmonitoredItem> }) {
  const dismiss = useDismissUnmonitored();
  return (
    <li className="unmon">
      <div className="unmon-head">
        <strong>{item.name}</strong>
        {item.sources.map((s) => (
          <Badge key={s} tone="info">
            {SOURCE_LABEL[s]}
          </Badge>
        ))}
        {item.suggestedRoles.map((r) => (
          <span key={r} className="chip">
            {r}
          </span>
        ))}
      </div>
      <p className="muted small mono">{[...item.addresses, ...item.macs, item.os ?? ""].filter(Boolean).join("  ")}</p>
      {item.installCommand ? <pre className="mono small">{item.installCommand}</pre> : null}
      <div className="btn-row">
        {item.installCommand ? <CopyButton text={item.installCommand} label="Copy install command" /> : null}
        <button
          type="button"
          className="btn btn-quiet"
          disabled={dismiss.isPending}
          onClick={() => dismiss.mutate(item.key)}
          aria-label={`Dismiss ${item.name}`}
        >
          Dismiss
        </button>
      </div>
    </li>
  );
}

export function NotMonitored() {
  const q = useUnmonitored();
  return (
    <Async q={q} label="Looking for machines without a daemon">
      {({ items }) => {
        const candidates = items.filter((i) => i.kind === "candidate");
        const devices = items.filter((i) => i.kind === "device");
        return (
          <>
            {candidates.length === 0 ? (
              <Empty title="Every known machine has a daemon">
                Tailscale machines, Proxmox nodes and Pi-subnet machines without one would be listed here. Proxmox
                guests are monitored through the Proxmox integration.
              </Empty>
            ) : (
              <ul className="unmons">
                {candidates.map((i) => (
                  <UnmonitoredRow key={i.key} item={i} />
                ))}
              </ul>
            )}
            {devices.length > 0 ? (
              <details className="devices">
                <summary>
                  Network devices <span className="muted">({devices.length}, DHCP only, OS unknown)</span>
                </summary>
                <ul className="unmons">
                  {devices.map((i) => (
                    <UnmonitoredRow key={i.key} item={i} />
                  ))}
                </ul>
              </details>
            ) : null}
          </>
        );
      }}
    </Async>
  );
}
