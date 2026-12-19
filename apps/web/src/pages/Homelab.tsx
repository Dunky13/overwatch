import { useState } from "react";
import { Link } from "react-router";
import type { z } from "zod";
import { type TailscaleDevice, volumeKey } from "@overwatch/protocol";
import { ProxmoxGate, OpnsenseGate, TailscaleGate } from "../gate.tsx";
import { bytes, percent, ratioPercent, relTime, uptime } from "../format.ts";
import { HBars, type HRow } from "../charts.tsx";
import { missingCaption, useOpnsenseData, usePrinterData, useProxmoxData, useTailscaleData } from "../integrations.ts";
import { useIgnoredVolumes } from "../queries.ts";
import { Kpi, KpiRow, SegMeter } from "../kpi.tsx";
import { MetricChart } from "../metricChart.tsx";
import { BackupsSection } from "./Backups.tsx";
import { statusLabel } from "./PrinterPanel.tsx";
import { Badge, Empty, Meter, PageHeader, Section, Time } from "../ui.tsx";

const actionLink = (action: string, input: Record<string, string | number>) =>
  `/actions?${new URLSearchParams({ action, ...Object.fromEntries(Object.entries(input).map(([k, v]) => [k, String(v)])) })}`;

function Proxmox() {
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
                      {n.node}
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
          <Section title={`Guests (${p.guests.filter((g) => !g.template).length})`}>
            <table className="rtable">
              <thead>
                <tr>
                  <th scope="col">Guest</th>
                  <th scope="col">Status</th>
                  <th scope="col">CPU</th>
                  <th scope="col">Memory</th>
                  <th scope="col">Uptime</th>
                  <th scope="col">Power</th>
                </tr>
              </thead>
              <tbody>
                {p.guests
                  .filter((g) => !g.template)
                  .map((g) => (
                    <tr key={g.vmid}>
                      <th scope="row" data-label="Guest">
                        {g.name}
                        <span className="muted small block">
                          {g.type === "lxc" ? "LXC" : "VM"} {g.vmid} on {g.node}
                        </span>
                        {g.tags.map((t) => (
                          <span key={t} className="chip">
                            {t}
                          </span>
                        ))}
                      </th>
                      <td data-label="Status">
                        <Badge tone={g.status === "running" ? "ok" : "muted"}>{g.status}</Badge>
                      </td>
                      <td data-label="CPU" className="mono">
                        {g.status === "running" ? percent(g.cpu * 100) : "n/a"}
                      </td>
                      <td data-label="Memory" className="mono">
                        {g.status === "running" ? `${bytes(g.mem)} / ${bytes(g.maxmem)}` : bytes(g.maxmem)}
                      </td>
                      <td data-label="Uptime">{g.status === "running" ? uptime(g.uptime) : "n/a"}</td>
                      <td data-label="Power">
                        <span className="btn-row">
                          {g.status === "running" ? (
                            <>
                              <Link
                                className="btn"
                                to={actionLink("proxmox.power", { vmid: g.vmid, op: "shutdown" })}
                                aria-label={`Plan shutdown of ${g.name}`}
                              >
                                Shutdown
                              </Link>
                              <Link
                                className="btn"
                                to={actionLink("proxmox.power", { vmid: g.vmid, op: "reboot" })}
                                aria-label={`Plan reboot of ${g.name}`}
                              >
                                Reboot
                              </Link>
                            </>
                          ) : (
                            <Link
                              className="btn"
                              to={actionLink("proxmox.power", { vmid: g.vmid, op: "start" })}
                              aria-label={`Plan start of ${g.name}`}
                            >
                              Start
                            </Link>
                          )}
                        </span>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
            <p className="muted small">
              Next free VMID: {p.nextId ?? "unknown"}.{" "}
              <Link to={actionLink("community-scripts.launch", {})}>Launch a community-scripts app</Link>
            </p>
          </Section>
          <Section title="Storage">
            <ul className="bars">
              {p.storage
                .filter((s) => !ignored.has(volumeKey.pve(s.node, s.storage)))
                .map((s) => (
                  <li key={`${s.node}/${s.storage}`}>
                    <span>
                      {s.storage} <span className="muted small">on {s.node}</span>
                    </span>
                    <Meter value={ratioPercent(s.used, s.total)} label={`${s.storage} used`} warnAt={80} badAt={90} />
                    <span className="mono small">
                      {bytes(s.used)} / {bytes(s.total)}
                    </span>
                  </li>
                ))}
            </ul>
          </Section>
          <BackupsSection p={p} />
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
                      <td data-label="Node">{t.node}</td>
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
                        <Badge tone={/online|up|none/i.test(g.status) ? "ok" : "bad"}>{g.status}</Badge>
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
          <Section title="Interfaces">
            <table className="rtable">
              <thead>
                <tr>
                  <th scope="col">Interface</th>
                  <th scope="col">Device</th>
                  <th scope="col">Received</th>
                  <th scope="col">Sent</th>
                </tr>
              </thead>
              <tbody>
                {o.interfaces.map((i) => (
                  <tr key={i.device}>
                    <th scope="row" data-label="Interface">
                      {i.name}
                    </th>
                    <td data-label="Device" className="mono">
                      {i.device}
                    </td>
                    <td data-label="Received" className="mono">
                      {bytes(i.rxBytes)}
                    </td>
                    <td data-label="Sent" className="mono">
                      {bytes(i.txBytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
          <Section
            title="Caddy routes"
            aside={
              <span className="muted small">
                {o.caddy.domains.length} domains, {o.caddy.subdomains.length} subdomains
              </span>
            }
          >
            {o.caddy.subdomains.length === 0 ? (
              <Empty title="No Caddy subdomains" />
            ) : (
              <table className="rtable">
                <thead>
                  <tr>
                    <th scope="col">Subdomain</th>
                    <th scope="col">Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {o.caddy.subdomains.map((c) => (
                    <tr key={c.uuid}>
                      <th scope="row" data-label="Subdomain">
                        {c.name}
                      </th>
                      <td data-label="Detail" className="mono small">
                        {c.detail}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {o.caddy.accessLists.length > 0 ? (
              <p className="muted small">Access lists: {o.caddy.accessLists.map((a) => a.name).join(", ")}</p>
            ) : null}
          </Section>
          <Section
            title={`Kea leases (${o.keaLeases.length})`}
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

function Tailscale() {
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
                  <tr key={d.id}>
                    <th scope="row" data-label="Device">
                      {d.name}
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
                      <span className="btn-row">
                        {!d.authorized ? (
                          <Link
                            className="btn"
                            to={actionLink("tailscale.device", { op: "authorize", deviceId: d.id })}
                            aria-label={`Plan authorising ${d.name}`}
                          >
                            Authorise
                          </Link>
                        ) : null}
                        {!d.keyExpiryDisabled ? (
                          <Link
                            className="btn"
                            to={actionLink("tailscale.device", { op: "disable-key-expiry", deviceId: d.id })}
                            aria-label={`Plan disabling key expiry for ${d.name}`}
                          >
                            No expiry
                          </Link>
                        ) : null}
                        <Link
                          className="btn"
                          to={actionLink("tailscale.device", {
                            op: "set-tags",
                            deviceId: d.id,
                            tags: d.tags.join(","),
                          })}
                          aria-label={`Plan editing tags of ${d.name}`}
                        >
                          Tags
                        </Link>
                        <Link
                          className="btn btn-danger"
                          to={actionLink("tailscale.device", { op: "remove", deviceId: d.id })}
                          aria-label={`Plan removing ${d.name}`}
                        >
                          Remove
                        </Link>
                      </span>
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

function NotConfigured({ what, vars }: { what: string; vars: string }) {
  return (
    <p className="muted small nc">
      {what} not configured. <span className="mono">{vars}</span> <Link to="/settings">Settings</Link>
    </p>
  );
}

export function HomelabPage() {
  const pve = useProxmoxData();
  const opn = useOpnsenseData();
  const ts = useTailscaleData();
  const printer = usePrinterData();
  const guests = pve.data?.guests.filter((g) => !g.template);
  const running = guests?.filter((g) => g.status === "running").length ?? 0;
  const gw = opn.data?.gateways[0];
  const online = ts.data?.devices.filter((d) => d.online).length ?? 0;
  const nodeRows: HRow[] = (pve.data?.nodes ?? []).flatMap((n) => [
    { key: `${n.node}-cpu`, name: `${n.node} CPU`, frac: n.cpu, right: <b>{percent(n.cpu * 100)}</b> },
    {
      key: `${n.node}-mem`,
      name: `${n.node} memory`,
      frac: ratioPercent(n.mem, n.maxmem) / 100,
      right: (
        <>
          <b>{percent(ratioPercent(n.mem, n.maxmem))}</b> <span className="muted">{bytes(n.maxmem - n.mem)} free</span>
        </>
      ),
    },
  ]);
  return (
    <>
      <PageHeader title="Homelab" />
      <KpiRow label="Homelab summary">
        <Kpi
          icon="chip"
          label="Guests running"
          value={guests ? running : "—"}
          unit={guests ? `/ ${guests.length}` : undefined}
          caption={guests ? undefined : missingCaption("Proxmox", pve)}
          glyph={
            guests ? (
              <SegMeter
                lit={running}
                total={Math.max(guests.length, 1)}
                label={`${running} of ${guests.length} guests running`}
              />
            ) : undefined
          }
        />
        <Kpi
          icon="globe"
          label="WAN latency"
          value={gw?.delayMs != null ? gw.delayMs.toFixed(1) : "—"}
          unit={gw?.delayMs != null ? "ms" : undefined}
          caption={gw ? `${gw.name}, ${gw.status}` : missingCaption("OPNsense", opn)}
        />
        <Kpi
          icon="list"
          label="DHCP leases"
          value={opn.data ? opn.data.keaLeases.length : "—"}
          caption={opn.data ? `${opn.data.keaReservations.length} reserved` : missingCaption("OPNsense", opn)}
        />
        <Kpi
          icon="cloud"
          label="Tailscale online"
          value={ts.data ? online : "—"}
          unit={ts.data ? `/ ${ts.data.devices.length}` : undefined}
          caption={ts.data ? undefined : missingCaption("Tailscale", ts)}
          glyph={
            ts.data ? (
              <SegMeter
                lit={online}
                total={Math.max(ts.data.devices.length, 1)}
                label={`${online} of ${ts.data.devices.length} devices online`}
              />
            ) : undefined
          }
        />
        {printer.status && printer.status.status !== "not-configured" ? (
          <Kpi
            icon="printer"
            label="Printer"
            to="/print"
            value={statusLabel(printer.data, printer.status.status === "error").text}
            caption={
              printer.data?.markers.length
                ? printer.data.markers
                    .map((m) => `${m.name.split(" ")[0]} ${m.level === null ? "?" : `${m.level}%`}`)
                    .join(", ")
                : undefined
            }
          />
        ) : null}
      </KpiRow>
      <section className="hero" aria-labelledby="hl-t">
        <div className="hero-head">
          <h2 id="hl-t">Capacity and latency</h2>
        </div>
        {nodeRows.length ? (
          <HBars rows={nodeRows} label="Proxmox node usage" />
        ) : (
          <NotConfigured what="Proxmox" vars="PROXMOX_URL PROXMOX_TOKEN_ID PROXMOX_TOKEN_SECRET" />
        )}
        {gw ? (
          <MetricChart
            series="gateway.delay"
            host={gw.name}
            rangeMs={24 * 3_600_000}
            title={`${gw.name} latency, 24 h`}
          />
        ) : null}
      </section>
      <details className="drill" open>
        <summary>Proxmox guests and tasks</summary>
        <Proxmox />
      </details>
      <details className="drill">
        <summary>OPNsense</summary>
        <Opnsense />
      </details>
      <details className="drill" open>
        <summary>Tailscale devices</summary>
        <Tailscale />
      </details>
    </>
  );
}
