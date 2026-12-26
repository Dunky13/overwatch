import type { LiHTMLAttributes, ReactNode, Ref } from "react";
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

/** One thing in its list: what it is, what there is to say about it, and at most one thing to do. Opens its page anywhere. */
export function ThingRow({
  to,
  name,
  tone,
  lines,
  meta,
  status,
  children,
  linked = {},
}: {
  /** Null when it has no page. */
  to: string | null;
  name: ReactNode;
  tone: Tone;
  lines: string[];
  meta?: ReactNode;
  status?: ReactNode;
  children?: ReactNode;
  /** From `useLinkedRow`. */
  linked?: LiHTMLAttributes<HTMLLIElement> & { ref?: Ref<HTMLLIElement> };
}) {
  return (
    <li className={`row ct-row tone-${tone}`} {...linked}>
      <span className="check-glyph" aria-hidden="true">
        {STATUS[tone][0]}
      </span>
      <span className="row-main">
        <strong>
          {to ? (
            <Link className="row-open" to={to}>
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
        {meta ? <span className="muted small">{meta}</span> : null}
      </span>
      {status}
      <span className="ct-end">{children}</span>
    </li>
  );
}

/** One container or VM. */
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
    <ThingRow
      to={guest ? `/homelab/guests/${vmid}` : null}
      name={name}
      tone={tone}
      lines={lines}
      meta={
        guest ? (
          <>
            {guest.type === "lxc" ? "LXC" : "VM"} {vmid} on <HostLink name={guest.node}>{guest.node}</HostLink>
            {ip ? ` · ${ip}` : null}
          </>
        ) : null
      }
      status={
        guest && guest.status !== "running" ? (
          <span className="row-status st-not-configured">
            <i aria-hidden="true" />
            {guest.status}
          </span>
        ) : null
      }
    >
      {children}
    </ThingRow>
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
