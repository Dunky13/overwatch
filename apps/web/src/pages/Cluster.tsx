import { useEffect, useId, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { z } from "zod";
import { compareK3s, type HostSummary, type K3sSnapshot, type LabelSelector } from "@overwatch/protocol";
import { hostState } from "./Hosts.tsx";
import { K3sGate } from "../gate.tsx";
import { bytes, percent, piThrottleFlags, plural, ratioPercent } from "../format.ts";
import { useHosts, usePodLogs, type PodLogParams } from "../queries.ts";
import { HostName } from "../identity.tsx";
import { missingCaption, restingNodes, shortName, useK3sData } from "../integrations.ts";
import { HostLink, hostNamed, useLinkedRow } from "../links.tsx";
import { Kpi, KpiRow, SegMeter } from "../kpi.tsx";
import { Async, Badge, Empty, Meter, PageHeader, Section, Time } from "../ui.tsx";
import { PiUpdates } from "./PiUpdates.tsx";

type K3s = z.infer<typeof K3sSnapshot>;
type K3sNode = K3s["nodes"][number];
type Pod = K3s["pods"][number];

const actionLink = (input: Record<string, string>) =>
  `/actions?${new URLSearchParams({ action: "cluster.upgrade", ...input })}`;

// system-upgrade-controller node selectors (parsed by the hub), evaluated against a node's labels.
export function selects(sel: z.infer<typeof LabelSelector>, labels: Record<string, string>): boolean {
  return (
    Object.entries(sel.matchLabels).every(([k, v]) => labels[k] === v) &&
    sel.matchExpressions.every((e) => {
      const v = labels[e.key];
      if (e.operator === "Exists") return e.key in labels;
      if (e.operator === "DoesNotExist") return !(e.key in labels);
      if (e.operator === "In") return v !== undefined && e.values.includes(v);
      if (e.operator === "NotIn") return v === undefined || !e.values.includes(v);
      return false;
    })
  );
}

// Proposed run label for the OS update Plan (the plan form shows it and it can be changed).
const runLabel = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
};

const k3sPlans = (k: K3s) => (k.upgradePlans ?? []).filter((p) => p.name.startsWith("k3s-"));
const coveredBy = (k: K3s, n: K3sNode) => k3sPlans(k).find((p) => selects(p.selector, n.labels)) ?? null;

function UpgradePanel({ k }: { k: K3s }) {
  const versions = [...new Set(k.nodes.map((n) => n.kubeletVersion))];
  const plans = k3sPlans(k);
  const pinned = [...new Set(plans.map((p) => p.version).filter((v) => v !== null))];
  const latest = k.latestK3s;
  // Only forward: a pin newer than the stable channel is not "behind".
  const behind = latest !== null && pinned.length > 0 && pinned.every((v) => compareK3s(latest, v) > 0);
  const manual = k.nodes.filter((n) => !coveredBy(k, n));
  const os = k.upgradePlans?.find((p) => p.name === "os-upgrade");
  const applying = (k.upgradePlans ?? []).flatMap((p) => p.applying.map((n) => `${n} (${p.name})`));
  return (
    <Section title="Kubernetes version">
      {k.upgradePlans === null ? (
        <p className="muted">
          Upgrade Plans are not readable: the system-upgrade-controller is missing, or the hub may not read
          plans.upgrade.cattle.io.
        </p>
      ) : (
        <>
          <p>
            Nodes run <b className="mono">{versions.join(", ")}</b>; the upgrade Plans pin{" "}
            <b className="mono">{pinned.join(", ") || "nothing"}</b>
            {latest ? (
              <>
                {" "}
                and the latest stable k3s is <b className="mono">{latest}</b>.
              </>
            ) : (
              "."
            )}
          </p>
          {applying.length > 0 ? <p className="banner banner-info">Upgrading now: {applying.join(", ")}</p> : null}
          <div className="btn-row">
            {behind && latest ? (
              <Link className="btn btn-primary" to={actionLink({ target: "k3s", version: latest })}>
                Plan k3s upgrade to {latest}
              </Link>
            ) : (
              <span className="muted small">
                {latest === null
                  ? "Latest stable k3s is unknown (update.k3s.io not reachable)."
                  : "k3s Plans are on (or past) the latest stable version."}
              </span>
            )}
            {os ? (
              <Link className="btn" to={actionLink({ target: "os", label: runLabel(new Date()) })}>
                Plan OS update
              </Link>
            ) : null}
          </div>
          <p className="muted small">
            A plan opens a pull request in the cluster's GitOps repo; after it is merged, Flux applies it and the
            system-upgrade-controller upgrades the server first, then the agents, cordoning and draining each node.
          </p>
          {manual.length > 0 ? (
            <p className="muted small">
              Not covered by any upgrade Plan (burst tiers, upgraded by hand per the pi-cluster runbook):{" "}
              {manual.map((n) => n.name).join(", ")}.
            </p>
          ) : null}
        </>
      )}
    </Section>
  );
}

function PodLogs({ id, pod, onClose }: { id: string; pod: Pod; onClose: () => void }) {
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => region.current?.focus(), []);
  const [p, setP] = useState<PodLogParams>({
    namespace: pod.namespace,
    pod: pod.name,
    container: pod.containers[0] ?? "",
    tail: 300,
    previous: false,
  });
  const q = usePodLogs(p);
  return (
    <div className="logs" role="region" id={id} ref={region} tabIndex={-1} aria-label={`Logs of ${pod.name}`}>
      <div className="btn-row">
        {pod.containers.length > 1 ? (
          <label className="field-inline">
            <span className="sr-only">Container</span>
            <select value={p.container} onChange={(e) => setP({ ...p, container: e.target.value })}>
              {pod.containers.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
        ) : null}
        <label className="field-inline">
          <span className="sr-only">Lines</span>
          <select value={p.tail} onChange={(e) => setP({ ...p, tail: Number(e.target.value) })}>
            {[100, 300, 1000, 2000].map((n) => (
              <option key={n} value={n}>{`Last ${n} lines`}</option>
            ))}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={p.previous} onChange={(e) => setP({ ...p, previous: e.target.checked })} />{" "}
          Previous instance
        </label>
        <button type="button" className="btn btn-quiet" onClick={() => void q.refetch()} disabled={q.isFetching}>
          Refresh
        </button>
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          Close
        </button>
      </div>
      {q.isError ? (
        <p role="alert" className="small">
          {q.error.message}
        </p>
      ) : (
        <pre className="mono small log-text" tabIndex={0}>
          {q.isPending ? "Loading…" : q.data.text || "(no output)"}
        </pre>
      )}
    </div>
  );
}

/** Pods with their logs, one log open at a time. `reasons` says why a pod is not ready. */
function PodRows({
  pods,
  linked,
  reasons,
}: {
  pods: Pod[];
  linked?: ReturnType<typeof useLinkedRow>;
  reasons?: ReadonlyMap<string, string>;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const list = useId();
  return (
    <ul className="rows">
      {pods.map((p) => {
        const key = podKey(p);
        const ok = p.phase === "Succeeded" || p.ready === p.containers.length;
        const reason = reasons?.get(key);
        return (
          <li key={key} className="pod-row" {...linked?.(key)}>
            <span className="row-main">
              <strong>{p.name}</strong>
              <span className="muted small">
                {p.namespace}
                {reasons ? <> on {p.node ? <HostLink name={p.node}>{p.node}</HostLink> : "no node yet"}</> : null}
              </span>
            </span>
            <span className="small">
              <Badge tone={ok ? "ok" : "warn"}>{reason ?? p.phase}</Badge>{" "}
              {p.containers.length > 0 ? (
                <span className="mono">
                  {p.ready}/{p.containers.length}
                </span>
              ) : null}
              {p.restarts > 0 ? <span className="muted">{` · ${plural(p.restarts, "restart")}`}</span> : null}
            </span>
            {p.containers.length > 0 ? (
              <button
                type="button"
                id={`${list}-btn-${key}`}
                className="btn btn-quiet"
                aria-expanded={open === key}
                aria-controls={`${list}-${key}`}
                onClick={() => setOpen(open === key ? null : key)}
              >
                Logs
              </button>
            ) : null}
            {open === key ? (
              <PodLogs
                id={`${list}-${key}`}
                pod={p}
                onClose={() => {
                  setOpen(null);
                  requestAnimationFrame(() => document.getElementById(`${list}-btn-${key}`)?.focus());
                }}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

const podKey = (p: { namespace: string; name: string }) => `${p.namespace}/${p.name}`;

/** What is broken stands first, with its logs. Home and the phone link here with `?pod=`. */
export function NotReady({ k }: { k: K3s }) {
  const linked = useLinkedRow("pod");
  const asked = useSearchParams()[0].get("pod");
  const known = new Map(k.pods.map((p) => [podKey(p), p]));
  const pods = k.notReadyPods.map((p) => known.get(podKey(p)) ?? { ...p, ready: 0, containers: [], startedAt: null });
  const reasons = new Map(k.notReadyPods.map((p) => [podKey(p), p.reason ?? p.phase]));
  const solved = asked !== null && !reasons.has(asked);
  return (
    <>
      {solved ? (
        <p className="banner banner-ok" role="note">
          {asked.split("/").at(-1)} is ready again, or a new pod took its place.
        </p>
      ) : null}
      {pods.length > 0 ? (
        <Section title={`Pods not ready (${pods.length})`} id="not-ready">
          <PodRows pods={pods} linked={linked} reasons={reasons} />
        </Section>
      ) : null}
    </>
  );
}

export function PodsByNode({ k }: { k: K3s }) {
  const byNode = Map.groupBy(k.pods, (p) => p.node ?? "unscheduled");
  const nodes = [...byNode.keys()].toSorted((a, b) => a.localeCompare(b));
  const cp = new Set(k.nodes.filter((n) => n.controlPlane).map((n) => n.name));
  return (
    <Section title={`All pods (${k.pods.length})`} id="pods">
      {nodes.map((node) => {
        const pods = byNode.get(node) ?? [];
        const unready = pods.filter((p) => p.phase !== "Succeeded" && p.ready < p.containers.length).length;
        return (
          <details key={node} className="pods-node">
            <summary>
              <b>{node}</b>
              {cp.has(node) ? <span className="chip">control plane</span> : null}
              <span className="muted small">
                {plural(pods.length, "pod")}
                {unready ? ` · ${unready} not ready` : ""}
              </span>
            </summary>
            <PodRows pods={pods} />
          </details>
        );
      })}
    </Section>
  );
}

/** Pis and k3s machines the cluster itself does not list: those it does are in its own table. */
function PiNodes({ listed }: { listed: ReadonlySet<string> | null }) {
  const q = useHosts();
  return (
    <Async q={q}>
      {({ hosts }) => {
        const all = hosts.filter(
          (h) =>
            (h.roles.includes("pi") || h.roles.includes("k3s")) &&
            ![h.name, h.info?.hostname ?? ""].some((n) => listed?.has(shortName(n))),
        );
        const pis = all.filter((h) => !h.asleep);
        const off = all.filter((h) => h.asleep).map((h) => h.name);
        if (all.length === 0)
          return listed?.size ? null : (
            <Empty title="No Pi or k3s machines reporting">Pair a machine with the pi or k3s role.</Empty>
          );
        return (
          <Section
            title={listed?.size ? "Raspberry Pis outside the cluster" : "Nodes"}
            id={listed?.size ? undefined : "nodes"}
          >
            {off.length > 0 ? <p className="muted">Switched off on purpose: {off.join(", ")}.</p> : null}
            <ul className="racks">
              {pis.map((h) => (
                <li key={h.id}>
                  <Link to={`/hosts/${h.id}`} className="rack">
                    <span className="rack-head">
                      <HostName name={h.name} />
                      <span className={`row-status st-${hostState(h)[1]}`}>
                        <i aria-hidden="true" />
                        {hostState(h)[0]}
                      </span>
                    </span>
                    <span className="rack-meter">
                      <span className="muted small">CPU</span>
                      {h.cpuPercent === null ? (
                        <span className="muted">n/a</span>
                      ) : (
                        <Meter value={h.cpuPercent} label={`${h.name} CPU`} />
                      )}
                      <b className="mono small">{h.cpuPercent === null ? "" : percent(h.cpuPercent)}</b>
                    </span>
                    <span className="rack-meter">
                      <span className="muted small">Mem</span>
                      {h.memUsedBytes === null || h.memTotalBytes === null ? (
                        <span className="muted">n/a</span>
                      ) : (
                        <Meter value={ratioPercent(h.memUsedBytes, h.memTotalBytes)} label={`${h.name} memory`} />
                      )}
                      <b className="mono small">
                        {h.memUsedBytes === null || h.memTotalBytes === null
                          ? ""
                          : percent(ratioPercent(h.memUsedBytes, h.memTotalBytes))}
                      </b>
                    </span>
                    {h.piThrottled ? (
                      <Badge tone="warn">{piThrottleFlags(h.piThrottled)[0] ?? "Throttled"}</Badge>
                    ) : null}
                  </Link>
                </li>
              ))}
            </ul>
          </Section>
        );
      }}
    </Async>
  );
}

function ClusterKpis() {
  const k = useK3sData();
  const hosts = useHosts();
  const nodes = k.data?.nodes;
  const ready = nodes?.filter((n) => n.ready).length ?? 0;
  const resting = restingNodes(nodes ?? [], hosts.data?.hosts ?? []).size;
  const expected = (nodes?.length ?? 0) - resting;
  const throttled = hosts.data?.hosts.filter((h) => h.piThrottled).length ?? 0;
  return (
    <KpiRow label="Cluster summary">
      <Kpi
        icon="queue"
        label="Nodes ready"
        to={nodes ? "#nodes" : undefined}
        value={nodes ? ready : "—"}
        unit={nodes ? `/ ${expected}` : undefined}
        caption={nodes ? (resting ? `${resting} switched off on purpose` : undefined) : missingCaption("k3s", k)}
        glyph={
          nodes ? (
            <SegMeter
              lit={ready}
              total={Math.max(expected, 1)}
              label={`${ready} of ${expected} nodes ready`}
              tone={ready < expected ? "bad" : "ok"}
            />
          ) : undefined
        }
      />
      <Kpi
        icon="chip"
        label="Pods"
        to={k.data ? (k.data.notReadyPods.length ? "#not-ready" : "#pods") : undefined}
        value={nodes ? nodes.reduce((a, n) => a + n.podCount, 0) : "—"}
        caption={
          k.data ? (
            <span className={k.data.notReadyPods.length ? "tone-text-warn" : undefined}>
              {k.data.notReadyPods.length} not ready
            </span>
          ) : undefined
        }
      />
      <Kpi
        icon="key"
        label="Control plane"
        value={
          nodes
            ? nodes
                .filter((n) => n.controlPlane)
                .map((n) => n.name)
                .join(", ") || "—"
            : "—"
        }
        caption={k.data ? `${k.data.totalRestarts} container restarts` : undefined}
      />
      <Kpi to="#nodes" icon="alert" label="Throttled Pis" value={throttled} tone={throttled ? "warn" : undefined} />
    </KpiRow>
  );
}

function Nodes({ k, hosts }: { k: K3s; hosts: HostSummary[] }) {
  const linked = useLinkedRow("node");
  const off = restingNodes(k.nodes, hosts);
  const throttled = (name: string) => hostNamed(hosts, name)?.piThrottled ?? 0;
  // Broken, then ready, then off on purpose.
  const order = (n: K3sNode) => (n.ready ? 1 : off.has(n.name) ? 2 : 0);
  return (
    <Section title="Nodes" id="nodes">
      <table className="rtable">
        <thead>
          <tr>
            <th scope="col">Node</th>
            <th scope="col">Status</th>
            <th scope="col">CPU</th>
            <th scope="col">Memory</th>
            <th scope="col">Pods</th>
            <th scope="col">k3s</th>
            <th scope="col">OS</th>
          </tr>
        </thead>
        <tbody>
          {k.nodes
            .toSorted((a, b) => order(a) - order(b))
            .map((n) => (
              <tr key={n.name} {...linked(n.name)}>
                <th scope="row" data-label="Node">
                  <HostLink name={n.name}>{n.name}</HostLink>
                  {n.controlPlane ? <span className="chip">control plane</span> : null}
                  {n.labels["fleet.example.net/tier"] ? (
                    <span className="muted small block">tier {n.labels["fleet.example.net/tier"]}</span>
                  ) : null}
                </th>
                <td data-label="Status">
                  <Badge tone={n.ready ? "ok" : off.has(n.name) ? "muted" : "bad"}>
                    {n.ready ? "Ready" : off.has(n.name) ? "Off on purpose" : "Not ready"}
                  </Badge>
                  {throttled(n.name) ? (
                    <Badge tone="warn">{piThrottleFlags(throttled(n.name))[0] ?? "Throttled"}</Badge>
                  ) : null}
                </td>
                <td data-label="CPU">
                  {n.cpuUsage === null ? (
                    <span className="muted">{k.metricsServer ? "no metrics" : "no metrics-server"}</span>
                  ) : (
                    <div className="meter-cell">
                      <Meter value={ratioPercent(n.cpuUsage, n.cpuAllocatable)} label={`${n.name} CPU`} />
                      <span className="mono small">
                        {percent(ratioPercent(n.cpuUsage, n.cpuAllocatable))} of {plural(n.cpuAllocatable, "core")}
                      </span>
                    </div>
                  )}
                </td>
                <td data-label="Memory">
                  {n.memUsageBytes === null ? (
                    <span className="muted">{k.metricsServer ? "no metrics" : "no metrics-server"}</span>
                  ) : (
                    <div className="meter-cell">
                      <Meter value={ratioPercent(n.memUsageBytes, n.memAllocatableBytes)} label={`${n.name} memory`} />
                      <span className="mono small">
                        {percent(ratioPercent(n.memUsageBytes, n.memAllocatableBytes))} of{" "}
                        {bytes(n.memAllocatableBytes)}
                      </span>
                    </div>
                  )}
                </td>
                <td data-label="Pods" className="mono">
                  {n.podCount}
                </td>
                <td data-label="k3s" className="small">
                  <span className="mono">{n.kubeletVersion}</span>
                  {k.latestK3s && compareK3s(k.latestK3s, n.kubeletVersion) > 0 ? (
                    <Badge tone="warn">{`${k.latestK3s} available`}</Badge>
                  ) : null}
                  <span className="muted block">
                    {(() => {
                      const plan = coveredBy(k, n);
                      if (!plan) return "upgraded by hand";
                      return plan.applying.includes(n.name) ? `upgrading (${plan.name})` : `via ${plan.name}`;
                    })()}
                  </span>
                </td>
                <td data-label="OS" className="small">
                  {n.osImage || "n/a"}
                  <span className="muted block mono">{n.kernelVersion}</span>
                </td>
              </tr>
            ))}
        </tbody>
      </table>
    </Section>
  );
}

export function ClusterPage() {
  const hosts = useHosts().data?.hosts ?? [];
  const k = useK3sData().data;
  return (
    <>
      <PageHeader title="Cluster" lede="The Raspberry Pi k3s cluster.">
        <Link className="btn" to="/actions?action=k8s.spin-up">
          Spin up a workload
        </Link>
      </PageHeader>
      <ClusterKpis />
      <K3sGate>
        {(now) => (
          <>
            <NotReady k={now} />
            <Nodes k={now} hosts={hosts} />
          </>
        )}
      </K3sGate>
      <PiNodes listed={k ? new Set(k.nodes.map((n) => shortName(n.name))) : null} />
      <PiUpdates />
      {k ? (
        <>
          <UpgradePanel k={k} />
          <PodsByNode k={k} />
          <Section title="Recent warnings">
            {k.warningEvents.length === 0 ? (
              <Empty title="No warning events" />
            ) : (
              <ul className="events">
                {k.warningEvents.map((e, i) => (
                  <li key={i}>
                    <strong>{e.reason}</strong>{" "}
                    <span className="mono small">
                      {e.object} in {e.namespace}
                    </span>
                    {e.count > 1 ? ` x${e.count}` : ""} <Time iso={e.lastSeen} />
                    <p className="muted">{e.message}</p>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </>
      ) : null}
    </>
  );
}
