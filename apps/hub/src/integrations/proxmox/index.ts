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
    const guests = resources.data.flatMap((r): Guest[] => {
      const type = r.type === "qemu" ? "qemu" : r.type === "lxc" ? "lxc" : null;
      return type && r.vmid !== undefined && r.node
        ? [
            {
              vmid: r.vmid,
              type,
              name: r.name ?? `${r.type}-${r.vmid}`,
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
