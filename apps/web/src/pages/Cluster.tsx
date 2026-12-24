import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { z } from "zod";
import { compareK3s, type K3sSnapshot, type LabelSelector } from "@overwatch/protocol";
import { hostState } from "./Hosts.tsx";
import { K3sGate } from "../gate.tsx";
import { bytes, percent, piThrottleFlags, ratioPercent } from "../format.ts";
import { useHosts, usePodLogs, type PodLogParams } from "../queries.ts";
import { HostName } from "../identity.tsx";
import { missingCaption, restingNodes, useK3sData } from "../integrations.ts";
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

export function PodsByNode({ k }: { k: K3s }) {
  const [open, setOpen] = useState<string | null>(null);
  const byNode = Map.groupBy(k.pods, (p) => p.node ?? "unscheduled");
  const nodes = [...byNode.keys()].toSorted((a, b) => a.localeCompare(b));
  const cp = new Set(k.nodes.filter((n) => n.controlPlane).map((n) => n.name));
  return (
    <Section title={`Pods (${k.pods.length})`}>
      {nodes.map((node) => {
        const pods = byNode.get(node) ?? [];
        const unready = pods.filter((p) => p.phase !== "Succeeded" && p.ready < p.containers.length).length;
        return (
          <details key={node} className="pods-node" open={unready > 0}>
            <summary>
              <b>{node}</b>
              {cp.has(node) ? <span className="chip">control plane</span> : null}
              <span className="muted small">
                {pods.length} pods{unready ? ` · ${unready} not ready` : ""}
              </span>
            </summary>
            <ul className="rows">
              {pods.map((p) => {
                const key = `${p.namespace}/${p.name}`;
                const ok = p.phase === "Succeeded" || p.ready === p.containers.length;
                return (
                  <li key={key} className="pod-row">
                    <span className="row-main">
                      <strong>{p.name}</strong>
                      <span className="muted small">{p.namespace}</span>
                    </span>
                    <span className="small">
                      <Badge tone={ok ? "ok" : "warn"}>{p.phase}</Badge>{" "}
                      <span className="mono">
                        {p.ready}/{p.containers.length}
                      </span>
                      {p.restarts > 0 ? <span className="muted">{` · ${p.restarts} restarts`}</span> : null}
                    </span>
                    <button
                      type="button"
                      id={`logs-btn-${key}`}
                      className="btn btn-quiet"
                      aria-expanded={open === key}
                      aria-controls={`logs-${key}`}
                      onClick={() => setOpen(open === key ? null : key)}
                    >
                      Logs
                    </button>
                    {open === key ? (
                      <PodLogs
                        id={`logs-${key}`}
                        pod={p}
                        onClose={() => {
                          setOpen(null);
                          requestAnimationFrame(() => document.getElementById(`logs-btn-${key}`)?.focus());
                        }}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </details>
        );
      })}
    </Section>
  );
}

function PiNodes() {
  const q = useHosts();
  return (
    <Async q={q}>
      {({ hosts }) => {
        const all = hosts.filter((h) => h.roles.includes("pi") || h.roles.includes("k3s"));
        const pis = all.filter((h) => !h.asleep);
        const off = all.filter((h) => h.asleep).map((h) => h.name);
        return all.length === 0 ? (
          <Empty title="No Pi or k3s hosts reporting">Pair a host with the pi or k3s role.</Empty>
        ) : (
          <>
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
          </>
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
        value={nodes ? nodes.reduce((a, n) => a + n.podCount, 0) : "—"}
        caption={k.data ? `${k.data.notReadyPods.length} not ready` : undefined}
        tone={k.data?.notReadyPods.length ? "warn" : undefined}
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
      <Kpi icon="alert" label="Throttled Pis" value={throttled} tone={throttled ? "warn" : undefined} />
    </KpiRow>
  );
}

export function ClusterPage() {
  const hosts = useHosts().data?.hosts ?? [];
  return (
    <>
      <PageHeader title="Cluster" lede="The Raspberry Pi k3s cluster.">
        <Link className="btn btn-primary" to="/actions?action=k8s.spin-up">
          Spin up a workload
        </Link>
      </PageHeader>
      <ClusterKpis />
      <section className="hero" aria-labelledby="rk-t">
        <div className="hero-head">
          <h2 id="rk-t">Nodes</h2>
        </div>
        <PiNodes />
      </section>
      <PiUpdates />
      <K3sGate>
        {(k) => {
          const off = restingNodes(k.nodes, hosts);
          return (
            <>
              <Section title="Kubernetes nodes">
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
                      .toSorted((a, b) => Number(b.ready) - Number(a.ready))
                      .map((n) => (
                        <tr key={n.name}>
                          <th scope="row" data-label="Node">
                            {n.name}
                            {n.controlPlane ? <span className="chip">control plane</span> : null}
                            {n.labels["fleet.example.net/tier"] ? (
                              <span className="muted small block">tier {n.labels["fleet.example.net/tier"]}</span>
                            ) : null}
                          </th>
                          <td data-label="Status">
                            <Badge tone={n.ready ? "ok" : off.has(n.name) ? "muted" : "bad"}>
                              {n.ready ? "Ready" : off.has(n.name) ? "Off on purpose" : "Not ready"}
                            </Badge>
                          </td>
                          <td data-label="CPU">
                            {n.cpuUsage === null ? (
                              <span className="muted">{k.metricsServer ? "no metrics" : "no metrics-server"}</span>
                            ) : (
                              <div className="meter-cell">
                                <Meter value={ratioPercent(n.cpuUsage, n.cpuAllocatable)} label={`${n.name} CPU`} />
                                <span className="mono small">
                                  {n.cpuUsage.toFixed(2)} / {n.cpuAllocatable}
                                </span>
                              </div>
                            )}
                          </td>
                          <td data-label="Memory">
                            {n.memUsageBytes === null ? (
                              <span className="muted">{k.metricsServer ? "no metrics" : "no metrics-server"}</span>
                            ) : (
                              <div className="meter-cell">
                                <Meter
                                  value={ratioPercent(n.memUsageBytes, n.memAllocatableBytes)}
                                  label={`${n.name} memory`}
                                />
                                <span className="mono small">
                                  {bytes(n.memUsageBytes)} / {bytes(n.memAllocatableBytes)}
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
                <p className="muted small">{k.totalRestarts} container restarts in total.</p>
              </Section>
              <UpgradePanel k={k} />
              <PodsByNode k={k} />
              <Section title={`Pods not ready (${k.notReadyPods.length})`}>
                {k.notReadyPods.length === 0 ? (
                  <Empty title="All pods are ready" />
                ) : (
                  <table className="rtable">
                    <thead>
                      <tr>
                        <th scope="col">Pod</th>
                        <th scope="col">Node</th>
                        <th scope="col">Phase</th>
                        <th scope="col">Reason</th>
                        <th scope="col">Restarts</th>
                      </tr>
                    </thead>
                    <tbody>
                      {k.notReadyPods.map((p) => (
                        <tr key={`${p.namespace}/${p.name}`}>
                          <th scope="row" data-label="Pod">
                            {p.name}
                            <span className="muted small block">{p.namespace}</span>
                          </th>
                          <td data-label="Node">{p.node ?? "unscheduled"}</td>
                          <td data-label="Phase">
                            <Badge tone="warn">{p.phase}</Badge>
                          </td>
                          <td data-label="Reason">{p.reason ?? "n/a"}</td>
                          <td data-label="Restarts" className="mono">
                            {p.restarts}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Section>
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
          );
        }}
      </K3sGate>
    </>
  );
}
