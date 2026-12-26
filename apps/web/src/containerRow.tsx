import type { ReactNode } from "react";
import { Link } from "react-router";
import type { Do } from "./containers.ts";
import { HostLink } from "./links.tsx";
import { PlanButton } from "./planButton.tsx";
import type { Tone } from "./ui.tsx";

export const STATUS: Record<Tone, [glyph: string, word: string]> = {
  ok: ["●", "Good"],
  info: ["◆", "Note"],
  warn: ["▲", "Needs attention"],
  bad: ["■", "Problem"],
  muted: ["○", "Not known"],
};

/** One container or VM: what it is, what there is to say about it, and at most one thing to do. Opens its page anywhere. */
export function ContainerRow({
  vmid,
  name,
  guest,
  ip,
  tone,
  lines,
  children,
}: {
  vmid: number;
  name: string;
  /** Null for an ID Proxmox no longer lists: it has no page. */
  guest: { type: "lxc" | "qemu"; node: string; status: string } | null | undefined;
  ip?: string | null;
  tone: Tone;
  lines: string[];
  children?: ReactNode;
}) {
  return (
    <li className={`row ct-row tone-${tone}`}>
      <span className="check-glyph" aria-hidden="true">
        {STATUS[tone][0]}
      </span>
      <span className="row-main">
        <strong>
          {guest ? (
            <Link className="row-open" to={`/homelab/guests/${vmid}`}>
              {name}
            </Link>
          ) : (
            name
          )}
          <span className="sr-only">: {STATUS[tone][1]}</span>
        </strong>
        {lines.map((l) => (
          <span key={l} className="small">
            {l}
          </span>
        ))}
        {guest ? (
          <span className="muted small">
            {guest.type === "lxc" ? "LXC" : "VM"} {vmid} on <HostLink name={guest.node}>{guest.node}</HostLink>
            {ip ? ` · ${ip}` : null}
          </span>
        ) : null}
      </span>
      {guest && guest.status !== "running" ? (
        <span className="row-status st-not-configured">
          <i aria-hidden="true" />
          {guest.status}
        </span>
      ) : null}
      <span className="ct-end">{children}</span>
    </li>
  );
}

export const DoButton = ({ fix, name, primary = false }: { fix: Do; name: string; primary?: boolean }) => (
  <PlanButton
    className={primary ? "btn btn-primary" : "btn"}
    actionId={fix.actionId}
    input={fix.input}
    label={`${fix.verb}: ${name}`}
  >
    {fix.verb}
  </PlanButton>
);
