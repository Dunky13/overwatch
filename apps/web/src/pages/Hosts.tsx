import { useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import type { z } from "zod";
import {
  jobWaiting,
  repoPath,
  type AgentConfigView,
  type AttentionItem,
  type GoingOn,
  type HostDetail,
  type HostSummary,
} from "@overwatch/protocol";
import { HostName, identity } from "../identity.tsx";
import { Icon } from "../icons.tsx";
import { Kpi, KpiRow, Ring } from "../kpi.tsx";
import { MetricChart, UNIT_FORMAT } from "../metricChart.tsx";
import { seriesUnit } from "../series.ts";
import { bytes, percent, piThrottleFlags, plural, ratioPercent, relTime, uptime } from "../format.ts";
import { GoingOnSections } from "../goingOn.tsx";
import {
  useHomelab,
  useHost,
  useHosts,
  useOverview,
  usePatchHost,
  useUpdateHost,
  useWhatsGoingOn,
} from "../queries.ts";
import { shortName, useK3sData, useProxmoxData } from "../integrations.ts";
import { HostLink } from "../links.tsx";
import { NotChecked } from "./HomelabGuest.tsx";
import { Findings } from "./HomelabSecurity.tsx";
import { Attention, headline, together } from "./Overview.tsx";
import { DiscoveredStrip, NotMonitored, ROLES, RoleChips } from "../onboarding.tsx";
import { errorMessage } from "../api.ts";
import { useToast } from "../toast.tsx";
import { Async, Badge, Empty, JsonTree, Loading, Meter, PageHeader, Section, Sparkline, Time } from "../ui.tsx";
import { HOUR, RANGES, useHostSeries } from "../useSeries.ts";

/** One word for a machine, and its row style. "Not responding" is trouble; "Off" was done on purpose. */
export const hostState = (h: Pick<HostSummary, "online" | "asleep">): [word: string, style: string] =>
  h.online ? ["On", "ok"] : h.asleep ? ["Off", "not-configured"] : ["Not responding", "warn"];

export const HostStatus = ({ h }: { h: Pick<HostSummary, "online" | "asleep" | "lastSeenAt"> }) =>
  h.online ? (
    <Badge tone="ok">On</Badge>
  ) : h.asleep ? (
    <Badge tone="muted">Off on purpose, since {relTime(h.lastSeenAt)}</Badge>
  ) : (
    <Badge tone="warn">Not responding since {relTime(h.lastSeenAt)}</Badge>
  );

const kindOf = (h: HostSummary) => {
  const kind =
    h.info?.os === "macos" ? "Mac" : h.roles.includes("pve") ? "Proxmox server" : (h.info?.model ?? h.roles.join(", "));
  return kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : "Machine";
};

// Updates switched off in daemon.toml: asking does nothing.
const updatesOff = (h: HostSummary) => h.info?.autoUpdate === false;

/** Asks each machine that is on to update its daemon now. A machine that is off updates by itself when it is back. */
function UpdateNow({ hosts, children }: { hosts: HostSummary[]; children: string }) {
  const update = useUpdateHost();
  const toast = useToast();
  const todo = hosts.filter((h) => h.outdated && h.online && !h.updateRequested && !updatesOff(h));
  const [first] = todo;
  if (!first) return null;
  const who = todo.length === 1 ? first.name : `${todo.length} machines`;
  const run = async () => {
    const version = first.latestDaemonVersion ? ` to v${first.latestDaemonVersion}` : "";
    if (
      !window.confirm(
        `Update overwatchd on ${who}${version}?\n\nThe daemon downloads the signed release, then restarts itself. That can take up to 10 minutes.`,
      )
    )
      return;
    const done = await Promise.allSettled(todo.map((h) => update.mutateAsync(h.id)));
    const failed = todo.filter((_, i) => done[i]?.status === "rejected").map((h) => h.name);
    if (failed.length > 0) toast(`Could not ask ${failed.join(", ")} to update. Try again.`, "bad");
    else toast(`Update requested for ${who}.`);
  };
  return (
    <button
      type="button"
      className="btn"
      disabled={update.isPending}
      aria-label={`${children}: overwatchd on ${who}`}
      onClick={() => void run()}
    >
      {update.isPending ? "Requesting…" : children}
    </button>
  );
}

export function DaemonVersion({ h, button = true }: { h: HostSummary; button?: boolean }) {
  return (
    <>
      <span className="mono small">{h.daemonVersion ? `v${h.daemonVersion}` : "unknown"}</span>
      {h.updateRequested ? <Badge tone="info">Update requested</Badge> : null}
      {h.outdated ? (
        <Badge tone="warn">Outdated{h.latestDaemonVersion ? `, latest v${h.latestDaemonVersion}` : ""}</Badge>
      ) : null}
      {h.outdated && updatesOff(h) ? <span className="muted small">Updates are off in its daemon.toml</span> : null}
      {h.outdated && !h.online && !updatesOff(h) ? (
        <span className="muted small">Updates when it is back on</span>
      ) : null}
      {button ? <UpdateNow hosts={[h]}>Update now</UpdateNow> : null}
    </>
  );
}

/** Where a notice asks for a newer daemon: the button that gets it, or why there is none yet. */
export function OldDaemon({ id }: { id: string }) {
  const h = useHosts().data?.hosts.find((x) => x.id === id);
  if (!h) return <Link to={`/hosts/${id}`}>Open the machine</Link>;
  if (h.updateRequested) return <Badge tone="info">Update requested</Badge>;
  if (h.outdated)
    return updatesOff(h) ? (
      <span className="small">Updates are off in its daemon.toml: run overwatchd update there.</span>
    ) : h.online ? (
      <UpdateNow hosts={[h]}>Update the daemon</UpdateNow>
    ) : (
      <span className="small">Updates when it is back on</span>
    );
  return <span className="small">That version is not released yet. The machine installs it by itself when it is.</span>;
}

/** Every machine with an old daemon, and one button for all of them. */
export function OldDaemons({ hosts }: { hosts: HostSummary[] }) {
  const old = hosts.filter((h) => h.outdated);
  const [first] = old;
  if (!first) return null;
  const byHand = old.filter(updatesOff).map((h) => h.name);
  const off = old.filter((h) => !h.online && !updatesOff(h)).map((h) => h.name);
  const asked = old.filter((h) => h.updateRequested).length;
  return (
    <div className="banner banner-warn banner-act" role="note">
      <span>
        <strong>
          {old.length === 1 ? `${first.name} runs` : `${old.length} machines run`} an old Overwatch daemon.
        </strong>{" "}
        {first.latestDaemonVersion ? `The latest is v${first.latestDaemonVersion}. ` : ""}
        {asked > 0 ? `Update requested${old.length > 1 ? ` on ${asked}` : ""}. ` : ""}
        {off.length + byHand.length < old.length
          ? `${old.length === 1 ? "It updates" : "Machines that are on update"} by ${old.length === 1 ? "itself" : "themselves"} within 10 minutes. `
          : ""}
        {off.length > 0 ? `${off.join(", ")} will update when back on. ` : ""}
        {byHand.length > 0 ? `Updates are off on ${byHand.join(", ")}: run overwatchd update there.` : ""}
      </span>
      <UpdateNow hosts={old}>{old.length === 1 ? "Update now" : "Update all now"}</UpdateNow>
    </div>
  );
}

type PveGuest = NonNullable<ReturnType<typeof useProxmoxData>["data"]>["guests"][number];

// Containers and VMs, folded under the node they run on. They are monitored through the Proxmox integration.
export function GuestRows({ guests, open = false }: { guests: PveGuest[]; open?: boolean }) {
  if (guests.length === 0) return null;
  const running = guests.filter((g) => g.status === "running").length;
  return (
    <li className="row-guests">
      <details open={open}>
        <summary className="small">
          {guests.length} {guests.length === 1 ? "container or VM" : "containers and VMs"}
          <span className="muted">{`· ${running} running`}</span>
        </summary>
        <ul className="rows">
          {guests.map((g) => {
            const up = g.status === "running";
            return (
              <li key={g.vmid} className="row">
                <Link to={`/homelab/guests/${g.vmid}`} className="row-link">
                  <span className="row-main">
                    <strong>{g.name}</strong>
                    <span className="muted small">
                      {g.type === "lxc" ? "LXC" : "VM"} {g.vmid}
                    </span>
                  </span>
                  <span className={`row-status st-${up ? "ok" : "not-configured"}`}>
                    <i aria-hidden="true" />
                    {up ? "Running" : g.status}
                  </span>
                  <span className="row-bars">
                    {up ? (
                      <MeterCell name="CPU" value={g.cpu * 100} label={`${g.name} CPU`} />
                    ) : (
                      <span className="muted small">CPU n/a</span>
                    )}
                    {up && g.maxmem > 0 ? (
                      <MeterCell name="Mem" value={ratioPercent(g.mem, g.maxmem)} label={`${g.name} memory`} />
                    ) : null}
                  </span>
                  <span className="row-age muted small">{up ? uptime(g.uptime) : ""}</span>
                  <Icon name="chevron" size={12} />
                </Link>
              </li>
            );
          })}
        </ul>
      </details>
    </li>
  );
}

const HISTORY = [
  { id: "host.cpu", label: "CPU" },
  { id: "host.mem", label: "Memory" },
  { id: "host.net.rx", label: "Network in" },
] as const;

function History({ hosts }: { hosts: { id: string; name: string }[] }) {
  const [series, setSeries] = useState<(typeof HISTORY)[number]["id"]>("host.cpu");
  const lines = useHostSeries(series, hosts, HOUR);
  const format = UNIT_FORMAT[seriesUnit(series)];
  return (
    <Section
      title="Last hour"
      aside={
        <div className="seg" role="group" aria-label="What to show">
          {HISTORY.map((m) => (
            <button key={m.id} type="button" aria-pressed={series === m.id} onClick={() => setSeries(m.id)}>
              {m.label}
            </button>
          ))}
        </div>
      }
    >
      <ul className="multiples">
        {hosts.map((h, i) => {
          const points = lines[i]?.points ?? [];
          const last = points.at(-1);
          return (
            <li key={h.id}>
              <Link to={`/hosts/${h.id}`} className="multiple">
                <span className="multiple-head">
                  <HostName name={h.name} />
                  <b className="mono">{last ? format(last.v) : "n/a"}</b>
                </span>
                <Sparkline
                  points={points}
                  label={`${h.name}, last hour`}
                  floor={0}
                  {...(series === "host.net.rx" ? {} : { ceil: 100 })}
                  color={identity(h.name).color}
                />
              </Link>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/** "4 on, 1 not responding, 7 switched off on purpose" */
export function machineSummary(list: Pick<HostSummary, "online" | "asleep">[]): string {
  const on = list.filter((h) => h.online).length;
  const off = list.filter((h) => h.asleep).length;
  const lost = list.length - on - off;
  return [`${on} on`, lost ? `${lost} not responding` : null, off ? `${off} switched off on purpose` : null]
    .filter((x) => x !== null)
    .join(", ");
}

export function HostsPage() {
  const q = useHosts();
  const pve = useProxmoxData();
  const hosts = useMemo(
    () => (q.data?.hosts ?? []).filter((h) => !h.asleep).map((h) => ({ id: h.id, name: h.name })),
    [q.data],
  );
  return (
    <>
      <PageHeader title="Machines" {...(q.data ? { lede: machineSummary(q.data.hosts) } : {})} />
      <DiscoveredStrip />
      <Async q={q} label="Loading machines">
        {({ hosts: list }) => {
          const guests = (pve.data?.guests ?? []).filter((g) => !g.template);
          // Each Proxmox node belongs to the first host whose name or hostname matches it.
          const nodeHost = new Map<string, string>();
          for (const h of list)
            for (const n of [shortName(h.name), shortName(h.info?.hostname ?? "")])
              if (n && !nodeHost.has(n)) nodeHost.set(n, h.id);
          const guestsOf = (hostId: string) => guests.filter((g) => nodeHost.get(shortName(g.node)) === hostId);
          const asleep = list.filter((h) => h.asleep);
          // Trouble first.
          const awake = list.filter((h) => !h.asleep).toSorted((a, b) => Number(a.online) - Number(b.online));
          const orphanNodes = [...new Set(guests.map((g) => g.node))].filter((n) => !nodeHost.has(shortName(n)));
          return list.length === 0 ? (
            <Empty title="No machines yet">
              Add one under <Link to="/settings">Settings</Link>.
            </Empty>
          ) : (
            <>
              <OldDaemons hosts={list} />
              <Section
                title="Right now"
                aside={
                  <span className="muted small">
                    <span className="peak-key" aria-hidden="true" /> 24 h peak
                  </span>
                }
              >
                <ul className={list.some((h) => h.gpuPercent !== null) ? "rows has-gpu" : "rows"}>
                  {awake.flatMap((h) => [
                    <li key={h.id} className="row">
                      <Link to={`/hosts/${h.id}`} className="row-link">
                        <span className="row-main">
                          <HostName name={h.name} />
                          <span className="muted small">{kindOf(h)}</span>
                        </span>
                        <span className={`row-status st-${hostState(h)[1]}`}>
                          <i aria-hidden="true" />
                          {hostState(h)[0]}
                        </span>
                        <span className="row-bars">
                          {h.cpuPercent === null ? (
                            <span className="muted small">CPU n/a</span>
                          ) : (
                            <MeterCell name="CPU" value={h.cpuPercent} label={`${h.name} CPU`} peak={h.peaks.cpu} />
                          )}
                          {h.memUsedBytes === null || h.memTotalBytes === null ? null : (
                            <MeterCell
                              name="Mem"
                              value={ratioPercent(h.memUsedBytes, h.memTotalBytes)}
                              label={`${h.name} memory`}
                              peak={h.peaks.mem}
                            />
                          )}
                          {h.gpuPercent === null ? null : (
                            <MeterCell name="GPU" value={h.gpuPercent} label={`${h.name} GPU`} peak={h.peaks.gpu} />
                          )}
                        </span>
                        <span className="row-age muted small">
                          <Time iso={h.lastSeenAt} />
                        </span>
                        <Icon name="chevron" size={12} />
                      </Link>
                      {h.outdated || h.updateRequested || h.piThrottled ? (
                        <span className="row-extra">
                          {/* The notice above the list has the button. */}
                          {h.outdated || h.updateRequested ? <DaemonVersion h={h} button={false} /> : null}
                          {h.piThrottled ? <Badge tone="warn">Slowed down by power or heat</Badge> : null}
                        </span>
                      ) : null}
                    </li>,
                    <GuestRows key={`${h.id}-guests`} guests={guestsOf(h.id)} />,
                  ])}
                  {orphanNodes.flatMap((n) => [
                    <li key={n} className="row">
                      <span className="row-main">
                        <HostName name={n} />
                        <span className="muted small">Proxmox node without a daemon</span>
                      </span>
                    </li>,
                    <GuestRows key={`${n}-guests`} guests={guests.filter((g) => g.node === n)} />,
                  ])}
                </ul>
              </Section>
              {asleep.length > 0 ? (
                <details className="drill">
                  <summary>
                    {asleep.length}{" "}
                    {asleep.every((h) => h.roles.includes("pi"))
                      ? asleep.length === 1
                        ? "Raspberry Pi"
                        : "Raspberry Pis"
                      : "machines"}{" "}
                    switched off on purpose
                  </summary>
                  <p className="muted small">
                    The cluster took them out of service before they went off. If the Pi scale-down did that, they come
                    back by themselves when there is work.
                  </p>
                  <ul className="rows">
                    {asleep.map((h) => (
                      <li key={h.id} className="row">
                        <Link to={`/hosts/${h.id}`} className="row-link">
                          <span className="row-main">
                            <HostName name={h.name} />
                            <span className="muted small">{kindOf(h)}</span>
                          </span>
                          <span className={`row-status st-${hostState(h)[1]}`}>
                            <i aria-hidden="true" />
                            {hostState(h)[0]}
                          </span>
                          <span className="row-age muted small">
                            <Time iso={h.lastSeenAt} />
                          </span>
                          <Icon name="chevron" size={12} />
                        </Link>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
              <History hosts={hosts} />
              <Section title="Not monitored" aside={<span className="muted small">Seen elsewhere, no daemon yet</span>}>
                <NotMonitored />
              </Section>
            </>
          );
        }}
      </Async>
    </>
  );
}

export function MeterCell({
  name,
  value,
  label,
  extra,
  peak,
}: {
  /** Shown before the percentage so a row of bars says which is which ("CPU", "Mem"). */
  name?: string;
  value: number;
  label: string;
  extra?: string;
  /** 24 h peak, drawn as a tick on the bar and named in the tooltip. */
  peak?: number | null;
}) {
  const peakNote = peak != null ? `24 h peak ${percent(peak)}` : undefined;
  return (
    <div className="meter-cell" title={[extra, peakNote].filter(Boolean).join(" · ") || undefined}>
      <Meter value={value} label={label} peak={peak} />
      <span className="mono small">
        {name ? <span className="muted">{name} </span> : null}
        {percent(value)}
      </span>
    </div>
  );
}

function DriftStatus({ r }: { r: AgentConfigView["rows"][number] }) {
  if (r.status === "same") return <Badge tone="ok">Same as newest</Badge>;
  if (r.status === "unreadable") return <Badge tone="muted">Unreadable here</Badge>;
  return (
    <Badge tone="warn">
      {/* One span: the badge lays out its children with a gap, which would space out the sentence. */}
      <span>
        {r.status === "missing" ? "Missing here; newest on " : "Differs from "}
        {r.newestHost} (modified <Time iso={r.newestModifiedAt} />)
      </span>
    </Badge>
  );
}

export function AgentConfigTable({ view }: { view: AgentConfigView }) {
  return (
    <>
      {view.rows.length === 0 ? (
        <Empty title="No files found">None of the configured paths exist on this machine.</Empty>
      ) : (
        <table className="rtable">
          <thead>
            <tr>
              <th scope="col">File</th>
              <th scope="col">Hash</th>
              <th scope="col">Size</th>
              <th scope="col">Modified</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {view.rows.map((r) => (
              <tr key={r.path}>
                <th scope="row" data-label="File" className="mono small">
                  {r.path}
                </th>
                <td data-label="Hash" className="mono small">
                  {r.sha256?.slice(0, 8) ?? "n/a"}
                </td>
                <td data-label="Size">{r.size === null ? "n/a" : bytes(r.size)}</td>
                <td data-label="Modified">{r.modifiedAt ? <Time iso={r.modifiedAt} /> : "n/a"}</td>
                <td data-label="Status">
                  <DriftStatus r={r} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {view.missingSkills.length > 0 ? (
        <p className="small group">
          <Badge tone="warn">Missing skills</Badge>{" "}
          {view.missingSkills.map((k) => `${k.name} (on ${k.host})`).join(", ")}
        </p>
      ) : null}
      {view.truncated ? <p className="muted small">Not every file was fingerprinted (cap reached).</p> : null}
    </>
  );
}

const isOk = <T extends { ok: boolean }>(d: T | null): d is Extract<T, { ok: true }> => d?.ok === true;

// Renders a daemon section: absent = collector off (left out), ok:false = collector failed (show why).
function Collector<T extends { ok: boolean }>({
  title,
  id,
  data,
  children,
}: {
  title: string;
  id?: string;
  data: T | null;
  children: (ok: Extract<T, { ok: true }>) => React.ReactNode;
}) {
  // Switched off, or its tool is not on this machine: nothing to say.
  if (data === null) return null;
  return (
    <Section title={title} id={id}>
      {isOk(data) ? (
        children(data)
      ) : (
        <p className="banner banner-warn" role="note">
          Could not be read: {"error" in data && typeof data.error === "string" ? data.error : "unknown error"}
        </p>
      )}
    </Section>
  );
}

// Edit roles and the executor flag (executor only makes sense for a Proxmox host).
function HostSettings({ host }: { host: HostSummary }) {
  const patch = usePatchHost();
  const toast = useToast();
  const [roles, setRoles] = useState<(typeof ROLES)[number][]>(host.roles);
  const [executor, setExecutor] = useState(host.executor);
  const isPve = roles.includes("pve");
  const dirty =
    roles.toSorted().join() !== host.roles.toSorted().join() || (isPve ? executor : false) !== host.executor;
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        patch.mutate(
          { id: host.id, roles, executor: isPve ? executor : false },
          {
            onSuccess: () => toast(`Saved settings for ${host.name}.`),
            onError: (err) => toast(errorMessage(err), "bad"),
          },
        );
      }}
    >
      <RoleChips value={roles} onChange={setRoles} label={`Roles for ${host.name}`} />
      <label className="check">
        <input
          type="checkbox"
          checked={isPve && executor}
          disabled={!isPve}
          onChange={(e) => setExecutor(e.target.checked)}
        />
        Executor (runs install jobs){isPve ? "" : ", only for machines with the pve role"}
      </label>
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={!dirty || patch.isPending}>
          {patch.isPending ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

/** Whether a Proxmox or cluster node of this name is this machine. */
const isNode = (h: HostSummary, node: string) =>
  [h.name, h.info?.hostname ?? ""].some((n) => n !== "" && shortName(n) === shortName(node));

// Items about a node carry its name, not the machine: its Proxmox storage, its place in the cluster.
const NODE_ITEM = /^(?:disk:pve|k3s-node|homelab:unchecked|backups-run-failed):([^:]+)/;

/** Everything on Home that is about this machine. */
export const aboutHost = (items: AttentionItem[], h: HostSummary): AttentionItem[] =>
  items.filter((it) => {
    const node = NODE_ITEM.exec(it.id)?.[1];
    return it.host?.id === h.id || it.hosts?.includes(h.id) || (node !== undefined && isNode(h, node));
  });

type Detail = z.infer<typeof HostDetail>;

const has = (n: number, what: string) => (n > 0 ? `, ${n} ${what}` : "");

/** What is on it, each opening its own list. */
function LivesHere({ d }: { d: Detail }) {
  const h = d.host;
  const guests = (useProxmoxData().data?.guests ?? []).filter((g) => !g.template && isNode(h, g.node));
  const node = useK3sData().data?.nodes.find((n) => isNode(h, n.name));
  const docker = d.containers?.ok ? d.containers.containers : [];
  const projects = d.projects?.ok ? d.projects.projects : [];
  const changed = projects.filter((p) => p.git && p.git.staged + p.git.modified + p.git.untracked > 0);
  const jobs = d.agentQueue?.ok ? d.agentQueue.jobs.filter((j) => j.kind !== "lease") : [];
  const skills = d.skills?.ok ? d.skills.skills.length : 0;
  const only = `?${new URLSearchParams({ host: h.id })}`;
  const facts: [label: string, value: string, to: string][] = [
    [
      "Docker containers",
      docker.length ? `${docker.length}${has(docker.filter((c) => c.state !== "running").length, "stopped")}` : "",
      "#docker",
    ],
    [
      "Cluster",
      node ? plural(node.podCount, "pod") : "",
      `/cluster?${new URLSearchParams({ node: node?.name ?? "" })}`,
    ],
    [
      "Projects",
      projects.length
        ? `${new Set(projects.map(repoPath)).size}${has(new Set(changed.map(repoPath)).size, "with uncommitted work")}`
        : "",
      `/projects${only}`,
    ],
    [
      "Agent jobs",
      jobs.length
        ? `${jobs.length}${has(jobs.filter((j) => j.state === "running").length, "running")}${has(jobs.filter(jobWaiting).length, "waiting")}`
        : "",
      `/queue${only}`,
    ],
    ["Skills", skills ? String(skills) : "", `/skills${only}`],
  ];
  const shown = facts.filter(([, value]) => value !== "");
  if (shown.length === 0 && guests.length === 0) return null;
  return (
    <Section title="What lives here">
      {shown.length > 0 ? (
        <dl className="facts">
          {shown.map(([label, value, to]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                {to.startsWith("#") ? (
                  <a className="name-link" href={to}>
                    {value}
                  </a>
                ) : (
                  <Link className="name-link" to={to}>
                    {value}
                  </Link>
                )}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {guests.length > 0 ? (
        <ul className="rows">
          <GuestRows guests={guests} open={guests.length <= 8} />
        </ul>
      ) : null}
    </Section>
  );
}

function Charts({ d }: { d: Detail }) {
  const h = d.host;
  const [range, setRange] = useState<(typeof RANGES)[number]["id"]>("24h");
  const rangeMs = RANGES.find((r) => r.id === range)?.ms ?? 0;
  const chart = (series: string) => (
    <MetricChart key={series} color={identity(h.name).color} series={series} host={h.id} rangeMs={rangeMs} />
  );
  const temps = d.system?.ok && d.system.gpus?.some((g) => g.tempC !== null);
  return (
    <Section
      title="History"
      aside={
        <div className="seg" role="group" aria-label="Time range">
          {RANGES.slice(0, 4).map((r) => (
            <button key={r.id} type="button" aria-pressed={range === r.id} onClick={() => setRange(r.id)}>
              {r.label}
            </button>
          ))}
        </div>
      }
    >
      <div className="chart-grid-2">
        {["host.cpu", "host.mem"].map(chart)}
        {h.gpuPercent !== null ? chart("host.gpu") : null}
        {h.gpuMemPercent !== null ? chart("host.gpu.mem") : null}
      </div>
      <details className="drill">
        <summary>Load, network and temperature</summary>
        <div className="chart-grid-2">
          {["host.load1", "host.net.rx", "host.net.tx", "host.temp.max"].map(chart)}
          {temps ? chart("host.gpu.temp") : null}
        </div>
      </details>
    </Section>
  );
}

/** Is it all right, what is it doing, what lives on it. Then its numbers over time, and everything it reports. */
function MachineDetail({ d }: { d: Detail }) {
  const h = d.host;
  const overview = useOverview();
  const now = useWhatsGoingOn();
  const lab = useHomelab();
  const found = lab.data?.findings.filter((f) => f.host?.id === h.id && !f.acknowledged) ?? [];
  // Together, so "all good" never stands above something still loading.
  if (overview.isPending || now.isPending || lab.isPending) return <Loading label="Loading machine" />;
  const sys = d.system?.ok ? d.system : null;
  const attention = aboutHost(overview.data?.attention ?? [], h);
  const mine = (list: GoingOn[] | undefined) =>
    (list ?? [])
      .filter((i) => (i.kind === "thread" || i.kind === "job") && i.where === h.name)
      // The page already names the machine.
      .map((i) => ({ ...i, where: "" }));
  const jobs = d.agentQueue?.ok ? d.agentQueue.jobs : [];
  const doing = {
    running: mine(now.data?.running),
    ended: mine(now.data?.ended),
    waiting: jobs.filter((j) => j.kind !== "lease" && jobWaiting(j)).length,
  };
  const unread = Object.entries({
    "its disks and load": d.system,
    "its projects": d.projects,
    "its agent queue": d.agentQueue,
    "its agent threads": d.llmThreads,
    "its skills": d.skills,
    "its agent config": d.agentConfig,
  }).flatMap(([what, part]) => (part && !part.ok ? `Could not be read: ${what}.` : []));
  const failed = [
    overview.isError ? "What needs attention could not be loaded." : null,
    now.isError ? "What is running could not be loaded." : null,
    lab.isError ? "Security notices could not be loaded." : null,
    ...unread,
  ].filter((x) => x !== null);
  // "All good" only when everything was looked at, and nothing else on this page says otherwise.
  const said = attention.some((i) => i.severity !== "info")
    ? ` ${headline(together(attention, h.id))}.`
    : found.length > 0
      ? ` ${plural(found.length, "security notice")}.`
      : h.online && failed.length === 0
        ? ` ${headline(attention)}.`
        : "";
  const up = h.online && h.info ? `, on for ${uptime((Date.now() - Date.parse(h.info.bootTime)) / 1000)}` : "";
  const full = h.diskMaxPercent ?? 0;
  const diskTone = full > 95 ? "bad" : full > 85 ? "warn" : "ok";
  const act = (it: AttentionItem) =>
    it.kind === "daemon-outdated" ? (
      <OldDaemon id={h.id} />
    ) : it.kind === "config-drift" && d.agentConfigView ? (
      <a className="btn" href="#agent-config">
        Compare
      </a>
    ) : null;
  return (
    <>
      <p className="crumbs">
        <Link to="/hosts">Machines</Link>
      </p>
      <PageHeader title={h.name} lede={`${kindOf(h)}${up}.${said}`}>
        <HostStatus h={h} />
      </PageHeader>
      <NotChecked what={failed} />
      {h.online ? null : <p className="muted small">This is what it last reported, {relTime(h.lastSeenAt)}.</p>}
      {attention.length > 0 ? (
        <Attention
          items={attention}
          own={{ page: `/hosts/${h.id}`, host: h.id, act }}
          silent={h.online ? new Set() : new Set([h.id])}
        />
      ) : null}
      {found.length > 0 ? (
        <Section title={`Security notices (${found.length})`}>
          <Findings list={found} by="check" />
        </Section>
      ) : null}
      {h.online ? (
        <KpiRow label="Right now">
          <Kpi
            icon="gauge"
            label="CPU"
            value={h.cpuPercent === null ? "—" : percent(h.cpuPercent)}
            to={sys ? "#processes" : undefined}
            glyph={<Ring fraction={(h.cpuPercent ?? 0) / 100} label="CPU" />}
          />
          <Kpi
            icon="chip"
            label="Memory"
            value={h.memUsedBytes === null ? "—" : bytes(h.memUsedBytes)}
            caption={h.memTotalBytes ? `of ${bytes(h.memTotalBytes)}` : undefined}
            to={sys ? "#processes" : undefined}
            glyph={<Ring fraction={ratioPercent(h.memUsedBytes ?? 0, h.memTotalBytes ?? 0) / 100} label="Memory" />}
          />
          <Kpi
            icon="disk"
            label="Fullest disk"
            value={h.diskMaxPercent === null ? "—" : percent(h.diskMaxPercent)}
            caption={h.diskMaxMount ?? undefined}
            tone={diskTone === "ok" ? undefined : diskTone}
            to={d.system ? "#disks" : undefined}
            glyph={<Ring fraction={(h.diskMaxPercent ?? 0) / 100} tone={diskTone} label="Fullest disk" />}
          />
        </KpiRow>
      ) : null}
      {doing.running.length + doing.waiting + doing.ended.length > 0 ? (
        <GoingOnSections {...doing} queue={`/queue?${new URLSearchParams({ host: h.id })}`} />
      ) : null}
      <LivesHere d={d} />
      <Charts d={d} />
      <Collector title="Disks" id="disks" data={d.system}>
        {(s) => (
          <table className="rtable">
            <thead>
              <tr>
                <th scope="col">Mount</th>
                <th scope="col">Filesystem</th>
                <th scope="col">Used</th>
                <th scope="col">Size</th>
              </tr>
            </thead>
            <tbody>
              {s.disks.map((disk) => (
                <tr key={disk.mount}>
                  <th scope="row" data-label="Mount" className="mono">
                    {disk.mount}
                  </th>
                  <td data-label="Filesystem">{disk.fs}</td>
                  <td data-label="Used">
                    <MeterCell
                      value={ratioPercent(disk.usedBytes, disk.totalBytes)}
                      label={`${disk.mount} used`}
                      extra={bytes(disk.usedBytes)}
                    />
                  </td>
                  <td data-label="Size">
                    {bytes(disk.usedBytes)} of {bytes(disk.totalBytes)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Collector>
      {sys ? (
        <>
          <Section title="Top processes" id="processes">
            <table className="rtable">
              <thead>
                <tr>
                  <th scope="col">Process</th>
                  <th scope="col">PID</th>
                  <th scope="col">CPU</th>
                  <th scope="col">Memory</th>
                </tr>
              </thead>
              <tbody>
                {sys.topProcesses.map((p) => (
                  <tr key={p.pid}>
                    <th scope="row" data-label="Process">
                      {p.name}
                    </th>
                    <td data-label="PID" className="mono">
                      {p.pid}
                    </td>
                    <td data-label="CPU" className="mono">
                      {percent(p.cpuPercent, 1)}
                    </td>
                    <td data-label="Memory" className="mono">
                      {bytes(p.memBytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
          {sys.gpuError ? (
            <p className="muted small" role="note">
              GPU readings failed: {sys.gpuError}
            </p>
          ) : null}
          {sys.gpus && sys.gpus.length > 0 ? (
            <Section title="GPUs">
              <ul className="bars">
                {sys.gpus.map((g) => (
                  <li key={g.index}>
                    <span>
                      {g.name}
                      {g.tempC !== null ? <span className="muted small"> {g.tempC.toFixed(0)} °C</span> : null}
                    </span>
                    {g.utilPercent !== null ? (
                      <Meter value={g.utilPercent} label={`${g.name} utilisation`} />
                    ) : (
                      <span className="muted small">utilisation n/a</span>
                    )}
                    <span className="mono small">
                      {g.utilPercent !== null ? percent(g.utilPercent) : "n/a"}
                      {g.memUsedBytes !== null ? (
                        <span className="muted">
                          {" "}
                          · {bytes(g.memUsedBytes)}
                          {g.memTotalBytes ? ` / ${bytes(g.memTotalBytes)}` : " in use"}
                        </span>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
        </>
      ) : null}
      <Collector title="Docker containers" id="docker" data={d.containers}>
        {(c) =>
          c.containers.length === 0 ? (
            <Empty title={`No containers on ${c.engine}`} />
          ) : (
            <table className="rtable">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Image</th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                {c.containers.map((x) => (
                  <tr key={x.id}>
                    <th scope="row" data-label="Name">
                      {x.name}
                    </th>
                    <td data-label="Image" className="mono small">
                      {x.image}
                    </td>
                    <td data-label="State">
                      <Badge tone={x.state === "running" ? "ok" : "muted"}>{x.status}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </Collector>
      {d.agentConfigView ? (
        <Section title="Agent config" id="agent-config">
          <AgentConfigTable view={d.agentConfigView} />
        </Section>
      ) : null}
      <Section title="Details">
        <dl className="facts">
          {h.info ? (
            <>
              <div>
                <dt>System</dt>
                <dd>
                  {h.info.os === "macos" ? "macOS" : "Linux"} {h.info.osVersion}
                </dd>
              </div>
              <div>
                <dt>Kernel</dt>
                <dd>{h.info.kernel}</dd>
              </div>
              <div>
                <dt>Hardware</dt>
                <dd>
                  {h.info.model ?? h.info.arch}, {h.info.cpuCount} cores, {bytes(h.info.memTotalBytes)}
                </dd>
              </div>
            </>
          ) : null}
          <div>
            <dt>Overwatch daemon</dt>
            <dd className="row-extra">
              <DaemonVersion h={h} button={false} />
            </dd>
          </div>
        </dl>
      </Section>
      <details className="drill">
        <summary>Everything else it reports</summary>
        {h.piThrottled ? (
          <p className="muted small">
            Raspberry Pi throttling: {piThrottleFlags(h.piThrottled).join(", ") || "flags set"} (0x
            {h.piThrottled.toString(16)}).
          </p>
        ) : null}
        {sys ? (
          <>
            {sys.temperaturesC.length > 0 ? (
              <Section title="Temperatures">
                <ul className="inline-list">
                  {sys.temperaturesC.map((t) => (
                    <li key={t.label}>
                      <span className="chip">
                        {t.label} <strong>{t.celsius.toFixed(0)} °C</strong>
                      </span>
                    </li>
                  ))}
                </ul>
              </Section>
            ) : null}
          </>
        ) : null}
        <Collector title="Tailscale" data={d.tailscale}>
          {(t) => (
            <>
              <p>
                <Badge tone={t.self.online ? "ok" : "bad"}>{t.backendState}</Badge>{" "}
                <span className="mono small">
                  {t.self.hostname} {t.self.ips.join(", ")}
                </span>
              </p>
              <table className="rtable">
                <thead>
                  <tr>
                    <th scope="col">Peer</th>
                    <th scope="col">OS</th>
                    <th scope="col">Address</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {t.peers.map((p) => (
                    <tr key={p.hostname}>
                      <th scope="row" data-label="Peer">
                        <HostLink name={p.hostname}>{p.hostname}</HostLink>
                        {p.exitNode ? <span className="chip">exit node</span> : null}
                      </th>
                      <td data-label="OS">{p.os}</td>
                      <td data-label="Address" className="mono small">
                        {p.ips[0]}
                      </td>
                      <td data-label="Status">
                        {p.online ? (
                          <Badge tone="ok">Online</Badge>
                        ) : (
                          <Badge tone="muted">
                            Seen <Time iso={p.lastSeen} />
                          </Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </Collector>
        {d.genericSections.length > 0 ? (
          <Section
            title="Other reported data"
            aside={<span className="muted small">Collectors without a dedicated view yet</span>}
          >
            {d.genericSections.map((g) => (
              <div key={g.name}>
                <JsonTree name={g.name} value={g.data} />
                <p className="muted small">
                  Reported <Time iso={g.reportedAt} />
                </p>
              </div>
            ))}
          </Section>
        ) : null}
      </details>
      <details className="drill">
        <summary>Roles and executor</summary>
        <HostSettings host={h} />
      </details>
    </>
  );
}

export function HostDetailPage() {
  const { id = "" } = useParams();
  const q = useHost(id);
  return (
    <Async q={q} label="Loading machine">
      {(d) => <MachineDetail key={d.host.id} d={d} />}
    </Async>
  );
}
