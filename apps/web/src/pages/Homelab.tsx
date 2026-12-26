import { useState } from "react";
import { Link, useLocation } from "react-router";
import type { z } from "zod";
import { type OpnsenseSnapshot, type TailscaleDevice, volumeKey } from "@overwatch/protocol";
import { ProxmoxGate, OpnsenseGate, TailscaleGate } from "../gate.tsx";
import { bytes, percent, ratioPercent, relTime, uptime } from "../format.ts";
import { containers, type Filter, useFilterCounts } from "../containers.ts";
import { gatewayUp, useOpnsenseData, useProxmoxData } from "../integrations.ts";
import { HostLink, useLinkedRow } from "../links.tsx";
import { CONTAINER_FILTERS } from "../nav.ts";
import { useHomelab, useIgnoredVolumes, useOverview } from "../queries.ts";
import { PlanButton } from "../planButton.tsx";
import { RowMenu } from "../rowMenu.tsx";
import { MetricChart } from "../metricChart.tsx";
import { AlignmentTab } from "./HomelabAlignment.tsx";
import { BackupBanner, BackupsSection } from "./Backups.tsx";
import { gaps, NotChecked } from "./HomelabGuest.tsx";
import { GuestList } from "./HomelabGuests.tsx";
import { SecurityTab } from "./HomelabSecurity.tsx";
import { UpdatesTab } from "./HomelabUpdates.tsx";
import { WakeSection } from "./WakeDevices.tsx";
import { Async, Badge, Empty, ExtLink, Meter, PageHeader, Section, Time } from "../ui.tsx";

function NodesTab() {
  const ignored = new Set(useIgnoredVolumes().data?.keys);
  return (
    <ProxmoxGate>
      {(p) => (
        <>
          <Section title="Nodes">
            <table className="rtable">
              <thead>
                <tr>
                  <th scope="col">Node</th>
                  <th scope="col">Status</th>
                  <th scope="col">CPU</th>
                  <th scope="col">Memory</th>
                  <th scope="col">Uptime</th>
                </tr>
              </thead>
              <tbody>
                {p.nodes.map((n) => (
                  <tr key={n.node}>
                    <th scope="row" data-label="Node">
                      <HostLink name={n.node}>{n.node}</HostLink>
                    </th>
                    <td data-label="Status">
                      <Badge tone={n.status === "online" ? "ok" : "bad"}>{n.status}</Badge>
                    </td>
                    <td data-label="CPU">
                      <div className="meter-cell">
                        <Meter value={n.cpu * 100} label={`${n.node} CPU`} />
                        <span className="mono small">
                          {percent(n.cpu * 100)} of {n.maxcpu} cores
                        </span>
                      </div>
                    </td>
                    <td data-label="Memory">
                      <div className="meter-cell">
                        <Meter value={ratioPercent(n.mem, n.maxmem)} label={`${n.node} memory`} />
                        <span className="mono small">
                          {bytes(n.mem)} / {bytes(n.maxmem)}
                        </span>
                      </div>
                    </td>
                    <td data-label="Uptime">{uptime(n.uptime)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
          <Section title="Storage">
            <ul className="bars">
              {p.storage
                .filter((s) => !ignored.has(volumeKey.pve(s.node, s.storage)))
                .map((s) => (
                  <li key={`${s.node}/${s.storage}`}>
                    <span>
                      {s.storage}{" "}
                      <span className="muted small">
                        on <HostLink name={s.node}>{s.node}</HostLink>
                      </span>
                    </span>
                    <Meter value={ratioPercent(s.used, s.total)} label={`${s.storage} used`} />
                    <span className="mono small">
                      {bytes(s.used)} / {bytes(s.total)}
                    </span>
                  </li>
                ))}
            </ul>
          </Section>
          <Section title="Recent tasks">
            {p.tasks.length === 0 ? (
              <Empty title="No recent tasks" />
            ) : (
              <table className="rtable">
                <thead>
                  <tr>
                    <th scope="col">Task</th>
                    <th scope="col">Node</th>
                    <th scope="col">Result</th>
                    <th scope="col">Started</th>
                  </tr>
                </thead>
                <tbody>
                  {p.tasks.slice(0, 15).map((t) => (
                    <tr key={t.upid}>
                      <th scope="row" data-label="Task">
                        {t.type}
                        <span className="muted small block">{t.user}</span>
                      </th>
                      <td data-label="Node">
                        <HostLink name={t.node}>{t.node}</HostLink>
                      </td>
                      <td data-label="Result">
                        {t.endedAt === null ? (
                          <Badge tone="info">running</Badge>
                        ) : (
                          <Badge tone={t.status === "OK" ? "ok" : "bad"}>{t.status ?? "done"}</Badge>
                        )}
                      </td>
                      <td data-label="Started">
                        <Time iso={t.startedAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Section>
        </>
      )}
    </ProxmoxGate>
  );
}

type Interface = z.infer<typeof OpnsenseSnapshot>["interfaces"][number];

/** What an interface is, in words: `vtnet1_vlan3` is "a VLAN on LAN". */
function interfaceKind(i: Interface, all: Interface[]): string {
  const vlan = /^(.+)_vlan(\d+)$/.exec(i.device);
  if (vlan) return `VLAN ${vlan[2]} on ${all.find((x) => x.device === vlan[1])?.name ?? vlan[1]}`;
  return i.device.startsWith("wg") ? "WireGuard tunnel" : "Network port";
}

function InterfaceRows({ list, all }: { list: Interface[]; all: Interface[] }) {
  return (
    <ul className="rows">
      {list.map((i) => (
        <li key={i.device} className="row pair-row">
          <span className="row-main">
            <strong>{i.name}</strong>
            <span className="small">
              {interfaceKind(i, all)} <span className="muted mono">{i.device}</span>
            </span>
            {i.addresses.map((a) => (
              <span key={a} className="muted small mono">
                {a}
              </span>
            ))}
          </span>
          <span className="pair-end small">
            <span>
              <span className="muted">in</span> <span className="mono">{bytes(i.rxBytes)}</span>
            </span>
            <span>
              <span className="muted">out</span> <span className="mono">{bytes(i.txBytes)}</span>
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export function Networks({ interfaces }: { interfaces: Interface[] }) {
  // Without an address, or only talking to itself: nothing on your network is behind it.
  const own = interfaces.filter((i) => i.addresses.length > 0 && !i.device.startsWith("lo"));
  const rest = interfaces.filter((i) => !own.includes(i));
  return (
    <Section title={`Networks (${own.length})`}>
      <InterfaceRows list={own} all={interfaces} />
      <p className="muted small">
        The address is the firewall's own on that network. In and out are seen from the firewall, since it last started.
      </p>
      {rest.length > 0 ? (
        <details className="drill">
          <summary>Without a network of their own ({rest.length})</summary>
          <InterfaceRows list={rest} all={interfaces} />
        </details>
      ) : null}
    </Section>
  );
}

function Opnsense() {
  const [showLeases, setShowLeases] = useState(false);
  return (
    <OpnsenseGate>
      {(o) => (
        <>
          <dl className="facts">
            <div>
              <dt>Firewall</dt>
              <dd>
                {o.system.name ?? "OPNsense"} {o.system.version ?? ""}
              </dd>
            </div>
            <div>
              <dt>Firmware</dt>
              <dd>
                {o.firmware.updatesAvailable ? (
                  <Badge tone="warn">Update available</Badge>
                ) : (
                  <Badge tone="ok">Up to date</Badge>
                )}{" "}
                {o.firmware.needsReboot ? <Badge tone="warn">Reboot needed</Badge> : null}
              </dd>
            </div>
            <div>
              <dt>DHCP leases</dt>
              <dd>
                {o.keaLeases.length} active, {o.keaReservations.length} reserved
              </dd>
            </div>
          </dl>
          <Section title="Gateways">
            {o.gateways.length === 0 ? (
              <Empty title="No gateways reported" />
            ) : (
              <table className="rtable">
                <thead>
                  <tr>
                    <th scope="col">Gateway</th>
                    <th scope="col">Status</th>
                    <th scope="col">Latency</th>
                    <th scope="col">Loss</th>
                  </tr>
                </thead>
                <tbody>
                  {o.gateways.map((g) => (
                    <tr key={g.name}>
                      <th scope="row" data-label="Gateway">
                        {g.name}
                        <span className="muted small block mono">{g.address ?? ""}</span>
                      </th>
                      <td data-label="Status">
                        <Badge tone={gatewayUp(g.status) ? "ok" : "bad"}>{g.status}</Badge>
                      </td>
                      <td data-label="Latency" className="mono">
                        {g.delayMs === null ? "n/a" : `${g.delayMs.toFixed(1)} ms`}
                      </td>
                      <td data-label="Loss" className="mono">
                        {g.lossPercent === null ? "n/a" : percent(g.lossPercent, 1)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Section>
          <Networks interfaces={o.interfaces} />
          <Section title={`Published sites (${o.caddy.sites?.length ?? 0})`}>
            {!o.caddy.sites?.length ? (
              <Empty
                title={
                  o.caddy.sites
                    ? "No sites in Caddy"
                    : "Caddy could not be read (not installed, or the hub's user needs Services: Caddy)"
                }
              />
            ) : (
              <ul className="rows">
                {o.caddy.sites.map((c) => (
                  <li key={c.fqdn} className="row pair-row">
                    <span className="row-main">
                      <strong>
                        <ExtLink href={`https://${c.fqdn}`}>{c.fqdn}</ExtLink>
                      </strong>
                      <span className="muted small mono">
                        {c.upstreams.map((u) => `${u.host}${u.port ? `:${u.port}` : ""}`).join(", ") || "n/a"}
                      </span>
                    </span>
                    <span className="pair-end">
                      <Badge tone={c.gate ? "ok" : "warn"}>{c.gate ?? "No access list"}</Badge>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section
            title={`DHCP leases (${o.keaLeases.length})`}
            aside={
              <button type="button" className="btn" aria-expanded={showLeases} onClick={() => setShowLeases((s) => !s)}>
                {showLeases ? "Hide" : "Show"}
              </button>
            }
          >
            {showLeases ? (
              <table className="rtable">
                <thead>
                  <tr>
                    <th scope="col">Hostname</th>
                    <th scope="col">IP</th>
                    <th scope="col">MAC</th>
                    <th scope="col">State</th>
                  </tr>
                </thead>
                <tbody>
                  {o.keaLeases.map((l) => (
                    <tr key={`${l.ip}-${l.mac}`}>
                      <th scope="row" data-label="Hostname">
                        {l.hostname ?? <span className="muted">unnamed</span>}
                      </th>
                      <td data-label="IP" className="mono">
                        {l.ip}
                      </td>
                      <td data-label="MAC" className="mono small">
                        {l.mac}
                      </td>
                      <td data-label="State">{l.state ?? "n/a"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
          </Section>
          <Section title="Services">
            <ul className="inline-list">
              {o.services.map((s) => (
                <li key={s.name} title={s.description ?? undefined}>
                  <Badge tone={s.running ? "ok" : "muted"}>{s.name}</Badge>
                </li>
              ))}
            </ul>
          </Section>
        </>
      )}
    </OpnsenseGate>
  );
}

type Device = z.infer<typeof TailscaleDevice>;
export const keyExpiryState = (
  d: Device,
  now = Date.now(),
): { tone: "ok" | "warn" | "bad" | "muted"; text: string } => {
  if (d.keyExpiryDisabled) return { tone: "muted", text: "No expiry" };
  if (!d.keyExpiry) return { tone: "muted", text: "n/a" };
  const days = (Date.parse(d.keyExpiry) - now) / 86_400_000;
  if (days < 0) return { tone: "bad", text: `Expired ${relTime(d.keyExpiry, now)}` };
  return { tone: days < 14 ? "warn" : "ok", text: `Expires ${relTime(d.keyExpiry, now)}` };
};

const tsAction = (deviceId: string, op: string, text: string, className = "menu-item") => (
  <li>
    <PlanButton className={className} actionId="tailscale.device" input={{ op, deviceId }}>
      {text}
    </PlanButton>
  </li>
);

function Tailscale() {
  const linked = useLinkedRow("device");
  return (
    <TailscaleGate>
      {(t) =>
        t.devices.length === 0 ? (
          <Empty title="No devices in the tailnet" />
        ) : (
          <table className="rtable">
            <thead>
              <tr>
                <th scope="col">Device</th>
                <th scope="col">Status</th>
                <th scope="col">Key</th>
                <th scope="col">Tags</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {t.devices.map((d) => {
                const k = keyExpiryState(d);
                return (
                  <tr key={d.id} {...linked(d.id)}>
                    <th scope="row" data-label="Device">
                      <HostLink name={d.name}>{d.name}</HostLink>
                      <span className="muted small block">
                        {d.os} {d.addresses[0] ?? ""}
                      </span>
                      {d.updateAvailable ? <Badge tone="info">Update</Badge> : null}
                    </th>
                    <td data-label="Status">
                      {!d.authorized ? (
                        <Badge tone="warn">Unauthorised</Badge>
                      ) : d.online ? (
                        <Badge tone="ok">Online</Badge>
                      ) : (
                        <Badge tone="muted">
                          Seen <Time iso={d.lastSeen} />
                        </Badge>
                      )}
                    </td>
                    <td data-label="Key">
                      <Badge tone={k.tone}>{k.text}</Badge>
                    </td>
                    <td data-label="Tags">
                      {d.tags.length ? (
                        d.tags.map((x) => (
                          <span key={x} className="chip">
                            {x}
                          </span>
                        ))
                      ) : (
                        <span className="muted">none</span>
                      )}
                    </td>
                    <td data-label="Actions">
                      <RowMenu label={`Actions for ${d.name}`}>
                        {!d.authorized ? tsAction(d.id, "authorize", "Authorise") : null}
                        {!d.keyExpiryDisabled ? tsAction(d.id, "disable-key-expiry", "Turn off key expiry") : null}
                        <li>
                          <Link
                            className="menu-item"
                            to={`/actions?${new URLSearchParams({
                              action: "tailscale.device",
                              op: "set-tags",
                              deviceId: d.id,
                              tags: d.tags.join(","),
                            })}`}
                          >
                            Edit tags
                          </Link>
                        </li>
                        {tsAction(d.id, "remove", "Remove", "menu-item menu-danger")}
                      </RowMenu>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )
      }
    </TailscaleGate>
  );
}

const TITLES = {
  security: "Security",
  nodes: "Proxmox nodes",
  network: "Network",
  tailscale: "Tailscale",
  wake: "Wake a device",
} as const;
const isTab = (id: string): id is keyof typeof TITLES => Object.hasOwn(TITLES, id);

function Containers({ filter }: { filter: Filter }) {
  const lab = useHomelab();
  const opn = useOpnsenseData();
  const overview = useOverview();
  const pve = useProxmoxData();
  const counts = useFilterCounts();
  return (
    <>
      <PageHeader title="Containers">
        <Link className="btn" to="/homelab/new">
          New container
        </Link>
      </PageHeader>
      <nav className="seg seg-wrap ct-filters" aria-label="Which containers">
        {CONTAINER_FILTERS.map((f) => (
          <Link key={f.id} to={f.to} aria-current={f.id === filter ? "page" : undefined}>
            {f.label}
            {counts[f.id] === undefined ? null : ` ${counts[f.id]}`}
          </Link>
        ))}
      </nav>
      {filter === "updates" ? (
        <Async q={lab} label="Loading updates">
          {(l) => <UpdatesTab updates={l.updates} />}
        </Async>
      ) : filter === "alignment" ? (
        <Async q={lab} label="Loading addresses">
          {(l) => <AlignmentTab view={l.alignment} />}
        </Async>
      ) : filter === "backups" ? (
        <ProxmoxGate>{(p) => <BackupsSection p={p} />}</ProxmoxGate>
      ) : (
        <ProxmoxGate>
          {(p) => {
            const missing = [
              ...gaps(p, opn.status?.status === "error", lab.isError),
              opn.data && !opn.data.caddy.sites ? "Who can open them is not checked: Caddy could not be read." : null,
              lab.data?.alignment.notChecked.length
                ? `Addresses and routes: not checked are ${lab.data.alignment.notChecked.join("; ")}.`
                : null,
              overview.isError ? "What Home knows about them could not be loaded." : null,
            ];
            return (
              <>
                <NotChecked what={missing} />
                <BackupBanner p={p} />
                <GuestList
                  list={containers({ p, lab: lab.data, attention: overview.data?.attention })}
                  opn={opn.data}
                  lab={lab.data}
                  onlyNeeds={filter === "needs"}
                  complete={
                    missing.every((x) => x === null) &&
                    Boolean(lab.data && overview.data) &&
                    // The last reading stays on screen while polls fail; the gate says so above it.
                    pve.status?.status !== "error"
                  }
                />
              </>
            );
          }}
        </ProxmoxGate>
      )}
    </>
  );
}

function Security() {
  const lab = useHomelab();
  const pve = useProxmoxData();
  const opn = useOpnsenseData();
  const missing = [
    pve.data ? null : "Proxmox",
    opn.data ? null : "OPNsense",
    // The last good reading stays on screen while polls fail, so it needs a warning of its own.
    pve.data && pve.status?.status === "error" ? "Proxmox (unreachable, showing its last reading)" : null,
    opn.data && opn.status?.status === "error" ? "OPNsense (unreachable, showing its last reading)" : null,
    opn.data && !opn.data.caddy.sites ? "Caddy (not installed, or the hub's user needs Services: Caddy)" : null,
    // Listing services needs a privilege of its own; without it a stopped CrowdSec would go unnoticed.
    opn.data?.services.length === 0 ? "the firewall's services (needs Status: Services)" : null,
  ].filter((x) => x !== null);
  return (
    <Async q={lab} label="Loading security notices">
      {(l) => <SecurityTab findings={l.findings} missing={[...missing, ...l.securityUnchecked]} />}
    </Async>
  );
}

function Network() {
  const gw = useOpnsenseData().data?.gateways[0];
  return (
    <>
      {gw ? (
        <section className="hero" aria-label="Gateway latency">
          <MetricChart
            series="gateway.delay"
            host={gw.name}
            rangeMs={24 * 3_600_000}
            title={`${gw.name} latency, 24 h`}
          />
        </section>
      ) : null}
      <Opnsense />
    </>
  );
}

export function HomelabPage() {
  const id = useLocation().hash.slice(1);
  const lab = useHomelab();
  if (!isTab(id)) return <Containers filter={CONTAINER_FILTERS.find((f) => f.id === id)?.id ?? "all"} />;
  return (
    <>
      <PageHeader title={TITLES[id]} />
      {id === "security" ? (
        <Security />
      ) : id === "wake" ? (
        <Async q={lab} label="Loading devices">
          {(l) => <WakeSection devices={l.devices} suggestions={l.suggestions} />}
        </Async>
      ) : id === "nodes" ? (
        <NodesTab />
      ) : id === "network" ? (
        <Network />
      ) : (
        <Tailscale />
      )}
    </>
  );
}
