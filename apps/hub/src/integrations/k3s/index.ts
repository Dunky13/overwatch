import { z } from "zod";
import { LabelSelector } from "@overwatch/protocol";
import { createHttpClient, HttpError, type FetchLike, type HttpClient } from "../../http.ts";
import { defineIntegration } from "../define.ts";
import { parseJson } from "../../json.ts";

// Kubernetes resource quantities: cpu -> cores, memory -> bytes. An unknown unit or shape is an error, not 0.
const UNITS: Record<string, number> = {
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  "": 1,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5,
  Ei: 1024 ** 6,
};
export function parseQuantity(q: string): number {
  const m = /^(\d+(?:\.\d+)?)([a-zA-Z]*)$/.exec(q.trim());
  if (!m || m[1] === undefined) throw new Error(`invalid Kubernetes quantity "${q}"`);
  const mult = UNITS[m[2] ?? ""];
  if (mult === undefined) throw new Error(`unknown unit "${m[2]}" in Kubernetes quantity "${q}"`);
  return Number(m[1]) * mult;
}

const Meta = z.looseObject({
  name: z.string(),
  namespace: z.string().optional(),
  labels: z.record(z.string(), z.string()).optional(),
  ownerReferences: z
    .array(z.looseObject({ kind: z.string(), name: z.string(), controller: z.boolean().optional() }))
    .optional(),
});

/**
 * The workload a pod belongs to, stable across restarts and runs: a ReplicaSet's name without its pod-template hash
 * (the Deployment), a Job's name without a CronJob's schedule suffix, else the owner itself. Null for bare pods.
 */
export function workloadOf(meta: {
  ownerReferences?: { kind: string; name: string; controller?: boolean }[] | undefined;
  labels?: Record<string, string> | undefined;
}): string | null {
  const owners = meta.ownerReferences ?? [];
  const o = owners.find((x) => x.controller) ?? owners[0];
  if (!o) return null;
  if (o.kind === "ReplicaSet") {
    const hash = meta.labels?.["pod-template-hash"];
    return hash && o.name.endsWith(`-${hash}`)
      ? o.name.slice(0, -hash.length - 1)
      : o.name.replace(/-[a-z0-9]{5,10}$/, "");
  }
  if (o.kind === "Job") return o.name.replace(/-\d{6,}$/, "");
  return o.name;
}
const Nodes = z.object({
  items: z.array(
    z.looseObject({
      metadata: Meta,
      spec: z.looseObject({ unschedulable: z.boolean().default(false) }).default({ unschedulable: false }),
      status: z.looseObject({
        conditions: z.array(z.looseObject({ type: z.string(), status: z.string() })).default([]),
        allocatable: z
          .looseObject({ cpu: z.string().default("0"), memory: z.string().default("0") })
          .default({ cpu: "0", memory: "0" }),
        nodeInfo: z
          .looseObject({
            kubeletVersion: z.string().default(""),
            osImage: z.string().default(""),
            kernelVersion: z.string().default(""),
          })
          .default({ kubeletVersion: "", osImage: "", kernelVersion: "" }),
      }),
    }),
  ),
});
const Pods = z.object({
  items: z.array(
    z.looseObject({
      metadata: Meta,
      spec: z
        .looseObject({
          nodeName: z.string().optional(),
          containers: z.array(z.looseObject({ name: z.string() })).default([]),
        })
        .default({ containers: [] }),
      status: z.looseObject({
        phase: z.string().default("Unknown"),
        reason: z.string().optional(),
        startTime: z.string().optional(),
        containerStatuses: z
          .array(
            z.looseObject({
              ready: z.boolean().default(false),
              restartCount: z.number().default(0),
              state: z
                .looseObject({ waiting: z.looseObject({ reason: z.string().optional() }).optional() })
                .default({}),
            }),
          )
          .default([]),
      }),
    }),
  ),
});
const Events = z.object({
  items: z.array(
    z.looseObject({
      metadata: Meta,
      involvedObject: z.looseObject({ kind: z.string().optional(), name: z.string().optional() }).default({}),
      reason: z.string().default(""),
      message: z.string().default(""),
      count: z.number().default(1),
      lastTimestamp: z.string().nullish(),
      eventTime: z.string().nullish(),
    }),
  ),
});
const NodeMetrics = z.object({
  items: z.array(z.looseObject({ metadata: Meta, usage: z.looseObject({ cpu: z.string(), memory: z.string() }) })),
});
const Plans = z.object({
  items: z.array(
    z.looseObject({
      metadata: Meta,
      spec: z.looseObject({ version: z.string().optional(), nodeSelector: LabelSelector.optional() }).default({}),
      status: z.looseObject({ applying: z.array(z.string()).default([]) }).default({ applying: [] }),
    }),
  ),
});
const Channels = z.object({ data: z.array(z.looseObject({ id: z.string(), latest: z.string().optional() })) });

// The stable channel moves rarely: ask every 6 h (15 min after a failure); keep the last good answer.
const LATEST_TTL_MS = 6 * 3600_000;
const LATEST_RETRY_MS = 15 * 60_000;
type Latest = { at: number; version: string | null; failed: boolean };
async function latestStable(fetch: FetchLike, now: number, latest: Latest): Promise<string | null> {
  if (now - latest.at < (latest.failed ? LATEST_RETRY_MS : LATEST_TTL_MS)) return latest.version;
  try {
    const res = await fetch("https://update.k3s.io/v1-release/channels", {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    const v = res.ok
      ? (parseJson(await res.text(), Channels).data.find((c) => c.id === "stable")?.latest ?? null)
      : null;
    Object.assign(latest, { at: now, version: v ?? latest.version, failed: v === null });
  } catch {
    Object.assign(latest, { at: now, failed: true });
  }
  return latest.version;
}

const readableOrNull = <T>(p: Promise<T>) =>
  p.catch((e) => {
    // Not installed (404) or not granted to the hub (403): the page says so instead of failing the poll.
    if (e instanceof HttpError && (e.status === 404 || e.status === 403)) return null;
    throw e;
  });

export const K8sObject = z.looseObject({
  kind: z.string().optional(),
  apiVersion: z.string().optional(),
  metadata: z.looseObject({ name: z.string().optional(), namespace: z.string().optional() }).optional(),
});

export const k3s = defineIntegration({
  id: "k3s",
  name: "k3s cluster",
  pollIntervalSec: 60,
  configure({ env, fetch }) {
    const c = env.k8s;
    if (!c) {
      const missing = env.partial.k3s;
      return { ok: false, reason: missing ? `missing ${missing.join(", ")}` : "K8S_API_URL, K8S_TOKEN not set" };
    }
    return {
      ok: true,
      client: {
        k8s: createHttpClient({
          baseUrl: c.url,
          headers: () => ({ authorization: `Bearer ${c.token}` }),
          caFile: c.caFile,
          fetch,
        }),
        fetch,
        latest: { at: 0, version: null, failed: false },
      },
    };
  },
  http: (client: { k8s: HttpClient; fetch: FetchLike; latest: Latest }) => client.k8s,
  async poll({ k8s: client, fetch, latest }, ctx) {
    const [nodes, pods, events, metrics, plans, latestK3s] = await Promise.all([
      client.get("/api/v1/nodes", Nodes),
      client.get("/api/v1/pods", Pods),
      client.get("/api/v1/events", Events, { fieldSelector: "type=Warning", limit: "200" }),
      client.get("/apis/metrics.k8s.io/v1beta1/nodes", NodeMetrics).catch((e) => {
        if (e instanceof HttpError && e.status === 404) return null; // metrics-server not installed
        throw e;
      }),
      readableOrNull(client.get("/apis/upgrade.cattle.io/v1/namespaces/system-upgrade/plans", Plans)),
      latestStable(fetch, ctx.now().getTime(), latest),
    ]);
    const usage = new Map((metrics?.items ?? []).map((m) => [m.metadata.name, m.usage]));
    const podsByNode = Map.groupBy(pods.items, (p) => p.spec.nodeName ?? "");
    const notReady = pods.items.flatMap((p) => {
      const phase = p.status.phase;
      const waiting = p.status.containerStatuses.find((c) => c.state.waiting?.reason)?.state.waiting?.reason ?? null;
      const unready = p.status.containerStatuses.some((c) => !c.ready);
      if (phase === "Succeeded" || (phase === "Running" && !unready)) return [];
      return [
        {
          namespace: p.metadata.namespace ?? "default",
          name: p.metadata.name,
          workload: workloadOf(p.metadata),
          node: p.spec.nodeName ?? null,
          phase,
          reason: waiting ?? p.status.reason ?? null,
          restarts: p.status.containerStatuses.reduce((a, c) => a + c.restartCount, 0),
        },
      ];
    });
    return {
      nodes: nodes.items.map((n) => {
        const u = usage.get(n.metadata.name);
        return {
          name: n.metadata.name,
          ready: n.status.conditions.some((c) => c.type === "Ready" && c.status === "True"),
          kubeletVersion: n.status.nodeInfo.kubeletVersion,
          cpuAllocatable: parseQuantity(n.status.allocatable.cpu),
          memAllocatableBytes: parseQuantity(n.status.allocatable.memory),
          cpuUsage: u ? parseQuantity(u.cpu) : null,
          memUsageBytes: u ? parseQuantity(u.memory) : null,
          podCount: podsByNode.get(n.metadata.name)?.length ?? 0,
          labels: n.metadata.labels ?? {},
          controlPlane: "node-role.kubernetes.io/control-plane" in (n.metadata.labels ?? {}),
          cordoned: n.spec.unschedulable,
          osImage: n.status.nodeInfo.osImage,
          kernelVersion: n.status.nodeInfo.kernelVersion,
        };
      }),
      pods: pods.items
        .map((p) => ({
          namespace: p.metadata.namespace ?? "default",
          name: p.metadata.name,
          node: p.spec.nodeName ?? null,
          phase: p.status.phase,
          ready: p.status.containerStatuses.filter((c) => c.ready).length,
          containers: p.spec.containers.map((c) => c.name),
          restarts: p.status.containerStatuses.reduce((a, c) => a + c.restartCount, 0),
          startedAt:
            p.status.startTime && !Number.isNaN(Date.parse(p.status.startTime))
              ? new Date(p.status.startTime).toISOString()
              : null,
        }))
        .toSorted((a, b) => `${a.namespace}/${a.name}`.localeCompare(`${b.namespace}/${b.name}`)),
      upgradePlans:
        plans === null
          ? null
          : plans.items.map((p) => ({
              name: p.metadata.name,
              version: p.spec.version ?? null,
              applying: p.status.applying,
              selector: p.spec.nodeSelector ?? { matchLabels: {}, matchExpressions: [] },
            })),
      latestK3s,
      notReadyPods: notReady,
      warningEvents: events.items
        .map((e) => ({
          namespace: e.metadata.namespace ?? "default",
          object: `${e.involvedObject.kind ?? ""}/${e.involvedObject.name ?? ""}`,
          reason: e.reason,
          message: e.message.slice(0, 300),
          count: e.count,
          lastSeen: ((t) => (t && !Number.isNaN(Date.parse(t)) ? new Date(t).toISOString() : null))(
            e.lastTimestamp ?? e.eventTime,
          ),
        }))
        .toSorted((a, b) => (b.lastSeen ?? "").localeCompare(a.lastSeen ?? ""))
        .slice(0, 30),
      totalRestarts: pods.items.reduce(
        (a, p) => a + p.status.containerStatuses.reduce((b, c) => b + c.restartCount, 0),
        0,
      ),
      metricsServer: metrics !== null,
    };
  },
  metrics(d, ctx) {
    const ts = ctx.now().getTime();
    return [
      { series: "k3s.restarts", scope: "cluster", ts, value: d.totalRestarts },
      { series: "k3s.pods.not-ready", scope: "cluster", ts, value: d.notReadyPods.length },
      ...d.nodes.flatMap((n) =>
        n.cpuUsage !== null && n.cpuAllocatable > 0
          ? [{ series: "k3s.node.cpu", scope: n.name, ts, value: (n.cpuUsage / n.cpuAllocatable) * 100 }]
          : [],
      ),
    ];
  },
});
