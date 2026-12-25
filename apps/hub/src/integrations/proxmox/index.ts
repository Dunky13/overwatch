import { z } from "zod";
import type { ProxmoxSnapshot } from "@overwatch/protocol";
import { createHttpClient, type HttpClient } from "../../http.ts";
import { defineIntegration } from "../define.ts";
import { collectBackups } from "./backups.ts";

type Guest = z.infer<typeof ProxmoxSnapshot>["guests"][number];
const data = <S extends z.ZodType>(s: S) => z.object({ data: s });
const n = z.number().optional().default(0);

const Node = z.looseObject({
  node: z.string(),
  status: z.string().default("unknown"),
  cpu: n,
  maxcpu: n,
  mem: n,
  maxmem: n,
  uptime: n,
});
/**
 * No room for an update, which downloads and unpacks before it removes the old files. Small disks are normal for small
 * containers, so little space alone is not enough. Proxmox reports 0 when it does not know.
 */
export const noRoom = (g: { disk: number; maxdisk: number }): boolean =>
  g.maxdisk > 0 && g.maxdisk - g.disk < 500e6 && g.disk / g.maxdisk > 0.7;

const Resource = z.looseObject({
  type: z.string(),
  vmid: z.number().int().optional(),
  name: z.string().optional(),
  node: z.string().optional(),
  storage: z.string().optional(),
  status: z.string().optional(),
  template: z.number().optional(),
  cpu: n,
  maxcpu: n,
  mem: n,
  maxmem: n,
  disk: n,
  maxdisk: n,
  netin: n,
  netout: n,
  uptime: n,
  tags: z.string().optional(),
});
const Task = z.looseObject({
  upid: z.string(),
  node: z.string(),
  type: z.string(),
  user: z.string(),
  starttime: z.number(),
  endtime: z.number().optional(),
  status: z.string().optional(),
});

export const ProxmoxNodes = data(z.array(Node));
export const ProxmoxResources = data(z.array(Resource));
export const ProxmoxTasks = data(z.array(Task));
// /cluster/nextid answers a numeric string.
export const ProxmoxNextId = data(z.coerce.number().int());

const LxcConfig = data(
  z.looseObject({
    unprivileged: z.coerce.number().optional(),
    onboot: z.coerce.number().optional(),
    net0: z.string().optional(),
  }),
);
const CONFIG_CONCURRENCY = 4;

/** `name=eth0,bridge=vmbr2,hwaddr=...,ip=dhcp,tag=6` */
export function parseLxcConfig(c: z.infer<typeof LxcConfig>["data"]): NonNullable<Guest["config"]> {
  const net = new Map((c.net0 ?? "").split(",").flatMap((p) => (p.includes("=") ? [splitOnce(p)] : [])));
  const tag = Number(net.get("tag"));
  const ip = net.get("ip")?.split("/")[0];
  return {
    unprivileged: c.unprivileged === 1,
    onboot: c.onboot === 1,
    bridge: net.get("bridge") ?? null,
    vlan: Number.isInteger(tag) ? tag : null,
    mac: net.get("hwaddr")?.toLowerCase() ?? null,
    ip: ip && /^\d/.test(ip) ? ip : null,
  };
}
const splitOnce = (p: string): [string, string] => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)];

// Extra detail per container: one that cannot be read just has no `config`.
async function readConfigs(client: HttpClient, guests: Guest[]): Promise<void> {
  const queue = guests.filter((g) => g.type === "lxc" && !g.template);
  const worker = async () => {
    for (let g = queue.shift(); g; g = queue.shift()) {
      const res = await client
        .get(`/nodes/${encodeURIComponent(g.node)}/lxc/${g.vmid}/config`, LxcConfig)
        .catch(() => null);
      if (res) g.config = parseLxcConfig(res.data);
    }
  };
  await Promise.all(Array.from({ length: CONFIG_CONCURRENCY }, worker));
}

/** Proxmox leaves the name out while it cannot read a guest; this stands in for it. */
export const unnamed = (type: string, vmid: number): string => `${type}-${vmid}`;

const toGuests = (resources: z.infer<typeof ProxmoxResources>): Guest[] =>
  resources.data.flatMap((r): Guest[] => {
    const type = r.type === "qemu" ? "qemu" : r.type === "lxc" ? "lxc" : null;
    return type && r.vmid !== undefined && r.node
      ? [
          {
            vmid: r.vmid,
            type,
            name: r.name ?? unnamed(type, r.vmid),
            node: r.node,
            status: r.status ?? "unknown",
            template: r.template === 1,
            cpu: r.cpu,
            maxcpu: r.maxcpu,
            mem: r.mem,
            maxmem: r.maxmem,
            disk: r.disk,
            maxdisk: r.maxdisk,
            netin: r.netin,
            netout: r.netout,
            uptime: r.uptime,
            tags: (r.tags ?? "").split(/[;,]/).filter(Boolean),
          },
        ]
      : [];
  });

/** All containers and VMs with their network settings, read now. */
export async function readGuests(client: HttpClient): Promise<Guest[]> {
  const guests = toGuests(await client.get("/cluster/resources", ProxmoxResources, { type: "vm" }));
  await readConfigs(client, guests);
  return guests;
}

export const proxmox = defineIntegration({
  id: "proxmox",
  name: "Proxmox VE",
  pollIntervalSec: 60,
  configure({ env, fetch }) {
    const c = env.proxmox;
    if (!c) {
      const missing = env.partial.proxmox;
      return {
        ok: false,
        reason: missing
          ? `missing ${missing.join(", ")}`
          : "PROXMOX_URL, PROXMOX_TOKEN_ID, PROXMOX_TOKEN_SECRET not set",
      };
    }
    return {
      ok: true,
      client: createHttpClient({
        baseUrl: `${c.url.replace(/\/$/, "")}/api2/json`,
        headers: () => ({ authorization: `PVEAPIToken=${c.tokenId}=${c.tokenSecret}` }),
        caFile: c.caFile,
        fetch,
      }),
    };
  },
  http: (client: HttpClient) => client,
  async poll(client) {
    const [nodes, resources, tasks, nextId] = await Promise.all([
      client.get("/nodes", ProxmoxNodes),
      client.get("/cluster/resources", ProxmoxResources),
      client.get("/cluster/tasks", ProxmoxTasks),
      client
        .get("/cluster/nextid", ProxmoxNextId)
        .then((r) => r.data)
        .catch(() => null),
    ]);
    const guests = toGuests(resources);
    await readConfigs(client, guests);
    // Backup status is extra: if it cannot be read, the rest of the snapshot still stands and Attention says so.
    let backupsError: string | undefined;
    const backups = await collectBackups(
      client,
      nodes.data.map((x) => ({ node: x.node, online: x.status === "online" })),
      guests.filter((g) => !g.template).map((g) => g.vmid),
    ).catch((e: unknown) => {
      backupsError = e instanceof Error ? e.message : String(e);
      return undefined;
    });
    const storage = resources.data.flatMap((r) =>
      r.type === "storage" && r.storage && r.node
        ? [{ storage: r.storage, node: r.node, status: r.status ?? "unknown", used: r.disk, total: r.maxdisk }]
        : [],
    );
    return {
      nodes: nodes.data.map((x) => ({
        node: x.node,
        status: x.status,
        cpu: x.cpu,
        maxcpu: x.maxcpu,
        mem: x.mem,
        maxmem: x.maxmem,
        uptime: x.uptime,
      })),
      guests,
      storage,
      tasks: tasks.data.slice(0, 30).map((t) => ({
        upid: t.upid,
        node: t.node,
        type: t.type,
        user: t.user,
        status: t.status ?? null,
        startedAt: new Date(t.starttime * 1000).toISOString(),
        endedAt: t.endtime ? new Date(t.endtime * 1000).toISOString() : null,
      })),
      nextId,
      backups,
      backupsError,
    };
  },
  metrics(d, ctx) {
    const ts = ctx.now().getTime();
    return [
      ...d.nodes.map((x) => ({ series: "proxmox.node.cpu", scope: x.node, ts, value: x.cpu * 100 })),
      ...d.guests.flatMap((g) => [
        { series: "proxmox.guest.running", scope: String(g.vmid), ts, value: g.status === "running" ? 1 : 0 },
        { series: "proxmox.guest.cpu", scope: String(g.vmid), ts, value: g.cpu * 100 },
        { series: "proxmox.guest.mem", scope: String(g.vmid), ts, value: g.mem },
      ]),
      ...d.storage
        .filter((s) => s.total > 0)
        .map((s) => ({
          series: "proxmox.storage.used",
          scope: `${s.node}:${s.storage}`,
          ts,
          value: (s.used / s.total) * 100,
        })),
    ];
  },
});
