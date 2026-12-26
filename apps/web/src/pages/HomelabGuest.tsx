import type { ReactElement, ReactNode } from "react";
import { Link, useParams } from "react-router";
import type { z } from "zod";
import type {
  AttentionItem,
  Finding,
  GuestUpdateView,
  HomelabView,
  OpnsenseSnapshot,
  ProxmoxSnapshot,
} from "@overwatch/protocol";
import { DoButton, STATUS } from "../containerRow.tsx";
import { fromHome } from "../containers.ts";
import { bytes, relTime, uptime } from "../format.ts";
import { ProxmoxGate } from "../gate.tsx";
import { oldCheck, staleLists, updateSummary } from "../guestUpdates.ts";
import { useOpnsenseData } from "../integrations.ts";
import { HostLink } from "../links.tsx";
import { MetricChart } from "../metricChart.tsx";
import { PlanButton } from "../planButton.tsx";
import { OldDaemon } from "./Hosts.tsx";
import { useHomelab, useOverview } from "../queries.ts";
import { Empty, ExtLink, PageHeader, Section, type Tone } from "../ui.tsx";
import { backupFix, backupState, backupText } from "../backups.ts";
import { Findings } from "./HomelabSecurity.tsx";

type Pve = z.infer<typeof ProxmoxSnapshot>;
export type Guest = Pve["guests"][number];
type Opn = z.infer<typeof OpnsenseSnapshot>;

export const addressOf = (g: Guest, opn: Opn | null, lab: HomelabView | undefined) => {
  const mac = g.config?.mac;
  const known = [...(opn?.keaReservations ?? []), ...(opn?.keaLeases ?? []), ...(opn?.arp ?? [])];
  return (
    g.config?.ip ??
    (mac ? known.find((x) => x.mac.toLowerCase() === mac)?.ip : undefined) ??
    lab?.alignment.guests.find((x) => x.vmid === g.vmid)?.ip ??
    null
  );
};

/** What could not be read right now, so nothing below it passes for checked. */
export function NotChecked({ what }: { what: (string | null)[] }) {
  const list = what.filter((x) => x !== null);
  return list.length > 0 ? (
    <p className="banner banner-warn" role="note">
      <strong>Not everything is checked.</strong> {list.join(" ")}
    </p>
  ) : null;
}
/** The gaps the container list and a container's page share. */
export const gaps = (p: Pve, opnDown: boolean, labFailed: boolean) => [
  opnDown ? "OPNsense cannot be reached: addresses and web access are its last reading." : null,
  labFailed ? "Updates and security notices could not be loaded." : null,
  p.backups
    ? p.backups.errors.length > 0
      ? `Backups are read only in part: ${p.backups.errors.join("; ")}.`
      : null
    : `Backups could not be read${p.backupsError ? `: ${p.backupsError}` : ""}.`,
];

type CheckProps = { tone: Tone; title: string; children: ReactNode; action?: ReactNode };
type Checked = ReactElement<CheckProps>;
// Problems first, then what is fine or not known in its usual order.
const FIRST: Partial<Record<Tone, number>> = { bad: 0, warn: 1 };
const worstFirst = (checks: Checked[]) =>
  checks.toSorted((a, b) => (FIRST[a.props.tone] ?? 2) - (FIRST[b.props.tone] ?? 2));

/** One question about the container, its answer, and what to do about it. */
function Check({ tone, title, children, action }: CheckProps) {
  return (
    <li className={`check-item tone-${tone}`}>
      <span className="check-glyph" aria-hidden="true">
        {STATUS[tone][0]}
      </span>
      <div className="check-body">
        <strong>
          {title}
          <span className="sr-only">: {STATUS[tone][1]}</span>
        </strong>
        <span className="muted">{children}</span>
      </div>
      {action}
    </li>
  );
}

function updateChecks({
  g,
  u,
  unchecked,
  oldDaemon,
}: {
  g: Guest;
  u: GuestUpdateView | undefined;
  unchecked: string | undefined;
  oldDaemon: string | undefined;
}): Checked[] {
  if (!u)
    return [
      <Check
        key="updates"
        tone="muted"
        title="Updates"
        action={oldDaemon && g.type === "lxc" && g.status === "running" ? <OldDaemon id={oldDaemon} /> : null}
      >
        {g.type === "qemu"
          ? "Overwatch checks containers only, not virtual machines."
          : g.status === "running"
            ? (unchecked ?? "Not checked yet. The node's daemon checks once an hour.")
            : "A stopped container is not checked."}
      </Check>,
    ];
  const pending = updateSummary(u);
  const up = g.status === "running";
  return [
    <Check
      key="packages"
      tone={
        u.error
          ? "warn"
          : u.os?.security
            ? "warn"
            : pending
              ? "info"
              : staleLists(u) || oldCheck(u) || !u.os
                ? "muted"
                : u.os?.rebootRequired
                  ? "info"
                  : "ok"
      }
      title="System packages"
      action={
        up && u.os && (pending || staleLists(u)) ? (
          <PlanButton actionId="guest.update" input={{ vmids: [g.vmid], scope: "os" }}>
            Update system packages
          </PlanButton>
        ) : null
      }
    >
      {u.error
        ? `Could not check: ${u.error}`
        : !u.os
          ? "Overwatch cannot read the packages of this system."
          : [
              pending ? `${pending} waiting` : oldCheck(u) ? "Nothing was waiting" : "Up to date",
              staleLists(u) ? "its package list is old, so more may be waiting" : null,
              u.os?.rebootRequired ? "restart needed" : null,
              `checked ${relTime(u.checkedAt)}${oldCheck(u) ? ", the node's daemon stopped checking since" : ""}`,
            ]
              .filter(Boolean)
              .join(", ")}
    </Check>,
    ...(u.app
      ? [
          <Check
            key="app"
            tone={u.appUpdate ? "info" : u.latest && !oldCheck(u) ? "ok" : "muted"}
            title={u.app.slug}
            action={
              up && (u.appUpdate || !u.latest) ? (
                <PlanButton actionId="guest.update" input={{ vmids: [g.vmid], scope: "app" }}>
                  {`Update ${u.app.slug}${u.latest ? ` to ${u.latest.version}` : ""}`}
                </PlanButton>
              ) : null
            }
          >
            Version {u.app.version ?? "unknown"}
            {u.appUpdate && u.latest ? (
              <>
                , <ExtLink href={u.latest.url}>{u.latest.version} is out</ExtLink>
              </>
            ) : u.latest ? (
              oldCheck(u) ? (
                `, the latest when it was checked ${relTime(u.checkedAt)}`
              ) : (
                ", the latest"
              )
            ) : (
              ", latest version not known"
            )}
          </Check>,
        ]
      : []),
  ];
}

function backupCheck({ g, p }: { g: Guest; p: Pve }): Checked {
  const b = p.backups?.guests.find((x) => x.vmid === g.vmid);
  const fix = b && backupFix(b, p);
  const link = fix ? (
    <DoButton fix={fix} name={g.name} primary />
  ) : (
    <Link className="btn" to="/homelab#backups">
      Backups
    </Link>
  );
  return (
    <Check key="backup" tone={b ? backupState(b).tone : "muted"} title="Backup" action={link}>
      {b ? `${backupText(b)}.` : (p.backupsError ?? "Not read yet.")}
    </Check>
  );
}

/** Whether its address, DHCP reservation and routes agree. Nothing for a machine that is not part of that. */
function addressCheck(g: Guest, lab: HomelabView | undefined): Checked[] {
  const a = lab?.alignment.guests.find((x) => x.vmid === g.vmid);
  if (!lab || !a) return [];
  const unread = lab.alignment.notChecked;
  return [
    <Check
      key="address"
      tone={a.problems.length > 0 ? "info" : unread.length > 0 ? "muted" : "ok"}
      title="Address and routes"
      action={
        a.problems.length > 0 ? (
          <Link className="btn" to="/homelab#alignment">
            Choose what to fix
          </Link>
        ) : null
      }
    >
      {a.problems.length > 0
        ? a.problems.map((x) => (
            <span key={`${x.title}:${x.detail}`} className="block">
              {x.title}. {x.detail}
            </span>
          ))
        : unread.length > 0
          ? `Not checked: ${unread.join("; ")}.`
          : "They match its ID and its name"}
    </Check>,
  ];
}

function accessCheck({
  g,
  ip,
  opn,
  down,
  findings,
  names,
}: {
  g: Guest;
  ip: string | null;
  opn: Opn | null;
  down: boolean;
  findings: Finding[];
  names: string[];
}): Checked {
  const sites = opn?.caddy.sites;
  if (!sites || !ip)
    return (
      <Check key="access" tone="muted" title="Who can open it">
        {ip ? "Not known: Caddy could not be read." : "Not known: its IP address was not found."}
      </Check>
    );
  const first = (host: string) => host.toLowerCase().split(".")[0] ?? "";
  const isMine = (host: string) => host === ip || first(host) === g.name.toLowerCase();
  // Names that belong to another container or to a device the firewall gave an address.
  const devices = [...(opn?.keaLeases ?? []), ...(opn?.keaReservations ?? [])].flatMap((l) => l.hostname ?? []);
  const others = new Set([...names, ...devices].map(first));
  const mine = sites.filter((s) => s.upstreams.some((u) => isMine(u.host)));
  // A site can also go to a name Overwatch cannot place, and that could be this container.
  const unplaced = (host: string) => !/^[\d.]+$|:/.test(host) && !others.has(first(host));
  const byName = sites.filter((s) => !mine.includes(s) && s.upstreams.some((u) => unplaced(u.host))).length;
  const intended = (fqdn: string) => findings.some((f) => f.kind === "open" && f.subject === fqdn && f.acknowledged);
  const open = mine.filter((s) => s.gate === null);
  const tone = open.some((s) => !intended(s.fqdn))
    ? "warn"
    : down || byName > 0
      ? "muted"
      : open.length > 0
        ? "info"
        : "ok";
  return (
    <Check key="access" tone={tone} title="Who can open it">
      {down ? "Last reading, OPNsense cannot be reached. " : null}
      {mine.length === 0
        ? byName > 0
          ? "No web address found. "
          : `No web address in Caddy. Reach it on ${ip} from your own network.`
        : mine.map((s) => (
            <span key={s.fqdn} className="block">
              <ExtLink href={`https://${s.fqdn}`}>{s.fqdn}</ExtLink>
              {s.gate
                ? `: ${s.gate}`
                : `: open to everyone, no access list${intended(s.fqdn) ? " (marked as intended)" : ""}. That includes the internet if your router sends web traffic to Caddy`}
            </span>
          ))}
      {byName > 0
        ? `Caddy also sends ${byName} ${byName === 1 ? "site" : "sites"} to a hostname Overwatch cannot place.`
        : null}
    </Check>
  );
}

const DAY = 86_400_000;

export function GuestDetail({
  g,
  p,
  opn,
  lab,
  attention,
  opnDown = false,
  labFailed = false,
}: {
  g: Guest;
  p: Pve;
  opn: Opn | null;
  lab: HomelabView | undefined;
  attention?: AttentionItem[] | undefined;
  opnDown?: boolean;
  labFailed?: boolean;
}) {
  const up = g.status === "running";
  const ip = addressOf(g, opn, lab);
  const findings: Finding[] = lab?.findings.filter((f) => f.vmid === g.vmid) ?? [];
  const power = (op: "shutdown" | "reboot" | "start", text: string, className = "btn") => (
    <PlanButton className={className} actionId="proxmox.power" input={{ vmid: g.vmid, op }}>
      {text}
    </PlanButton>
  );
  const facts: [string, ReactNode][] = [
    ["IP address", ip],
    ["MAC address", g.config?.mac ?? null],
    ["VLAN", g.config?.vlan ? `${g.config.vlan} on ${g.config.bridge ?? "?"}` : null],
    ["Node", <HostLink name={g.node}>{g.node}</HostLink>],
    ["CPU", `${g.maxcpu} ${g.maxcpu === 1 ? "core" : "cores"}`],
    ["Memory", g.maxmem ? (up ? `${bytes(g.mem)} of ${bytes(g.maxmem)}` : bytes(g.maxmem)) : null],
    ["Disk", g.maxdisk ? (g.disk ? `${bytes(g.disk)} of ${bytes(g.maxdisk)}` : bytes(g.maxdisk)) : null],
    ["Tags", g.tags.join(", ") || null],
  ];
  return (
    <>
      <p className="crumbs">
        <Link to="/homelab">Containers</Link>
      </p>
      <PageHeader title={g.name} lede={`${g.type === "lxc" ? "Container" : "Virtual machine"} ${g.vmid} on ${g.node}`}>
        {up ? (
          <>
            {power("reboot", "Restart")}
            {power("shutdown", "Shut down")}
          </>
        ) : g.status === "stopped" ? (
          power("start", "Start", "btn btn-primary")
        ) : null}
      </PageHeader>
      <NotChecked what={gaps(p, opnDown, labFailed)} />
      <ul className="checks" aria-label="How it is doing">
        {worstFirst([
          ...fromHome(attention, g).map((n) => (
            <Check key={n.text} tone={n.tone} title={n.text}>
              {n.advice}
            </Check>
          )),
          up || g.status === "stopped" ? (
            <Check key="state" tone={up ? "ok" : "info"} title={up ? "Running" : "Stopped"}>
              {up ? `For ${uptime(g.uptime)}` : "Nothing it serves can be reached."}
            </Check>
          ) : (
            <Check key="state" tone="warn" title={g.status === "unknown" ? "State unknown" : g.status}>
              Proxmox does not say whether it runs. Is {g.node} online?
            </Check>
          ),
          ...updateChecks({
            g,
            u: lab?.updates.guests.find((x) => x.vmid === g.vmid),
            unchecked: labFailed
              ? "Could not be loaded."
              : !lab
                ? "Loading…"
                : lab.updates.unchecked.find((x) => x.node === g.node)?.reason,
            oldDaemon: lab?.updates.unchecked.find((x) => x.node === g.node)?.oldDaemon,
          }),
          backupCheck({ g, p }),
          ...addressCheck(g, lab),
          accessCheck({
            g,
            ip,
            opn,
            down: opnDown,
            findings: lab?.findings ?? [],
            names: p.guests.map((x) => x.name),
          }),
        ])}
      </ul>
      {findings.length > 0 ? (
        <Section title="Security notices">
          <Findings list={findings} />
        </Section>
      ) : null}
      <Section title="Details">
        <dl className="facts">
          {facts.map(([k, v]) =>
            v ? (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ) : null,
          )}
        </dl>
      </Section>
      {up ? (
        <Section title="Last 24 hours">
          <div className="chart-pair">
            <MetricChart series="proxmox.guest.cpu" host={String(g.vmid)} rangeMs={DAY} title="CPU" />
            <MetricChart series="proxmox.guest.mem" host={String(g.vmid)} rangeMs={DAY} title="Memory" />
          </div>
        </Section>
      ) : null}
    </>
  );
}

export function GuestPage() {
  const vmid = Number(useParams().vmid);
  const opn = useOpnsenseData();
  const lab = useHomelab();
  const attention = useOverview().data?.attention;
  return (
    <ProxmoxGate>
      {(p) => {
        const g = p.guests.find((x) => x.vmid === vmid);
        return g ? (
          <GuestDetail
            g={g}
            p={p}
            opn={opn.data}
            opnDown={opn.status?.status === "error"}
            lab={lab.data}
            attention={attention}
            labFailed={lab.isError}
          />
        ) : (
          <Empty title="No such container">
            Proxmox does not list it (any more). Back to <Link to="/homelab">Containers</Link>.
          </Empty>
        );
      }}
    </ProxmoxGate>
  );
}
