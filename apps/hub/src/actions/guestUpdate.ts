import { z } from "zod";
import { and, desc, eq } from "drizzle-orm";
import { BACKUP_STALE_DAYS, ExecutorJob, GuestUpdateScope, type PlanStep } from "@overwatch/protocol";
import type { Db } from "../db/client.ts";
import { executorJobs } from "../db/schema.ts";
import { hostGuestUpdates } from "../homelab.ts";
import { noRoom, ProxmoxResources } from "../integrations/proxmox/index.ts";
import { readSnapshot } from "../integrations/store.ts";
import { updatingGuests } from "../jobs.ts";
import { nodeExecutor } from "./mirror.ts";
import { defineAction, notConfigured, PlanError, requireHttp } from "./types.ts";

const STORAGE_WARN_PCT = 85;
// The community-scripts updater skips a container above this when nobody is there to ask.
const APP_DISK_WARN_PCT = 80;
// Containers one machine updates at the same time: each has its own CPU and memory, but they share the machine's disk.
export const GUESTS_AT_ONCE = 4;

const Input = z.object({
  vmids: z
    .array(z.number().int().min(100).max(999_999_999))
    .min(1)
    .max(50)
    .refine((v) => new Set(v).size === v.length, "each container may appear once"),
  // os = the packages of the container's distribution; app = the community-scripts app installed in it.
  scope: GuestUpdateScope,
});

/** When the last update of this container failed or was cut off; null when it did not. */
export function lastFailedAt(db: Db, hostId: string, vmid: number): Date | null {
  const last = db
    .select()
    .from(executorJobs)
    .where(and(eq(executorJobs.hostId, hostId), eq(executorJobs.kind, "guest.update")))
    .orderBy(desc(executorJobs.createdAt))
    .all()
    .find((j) => {
      const spec = ExecutorJob.shape.spec.safeParse(JSON.parse(j.spec)); // a row from another version must not block every plan
      return spec.success && spec.data.kind === "guest.update" && spec.data.vmid === vmid;
    });
  // Cancelled after a daemon took it: it may have run on, and nobody heard how it ended.
  const failed = last?.status === "failed" || (last?.status === "cancelled" && last.assignedAt !== null);
  return failed ? (last.finishedAt ?? last.createdAt) : null;
}

export const guestUpdate = defineAction({
  id: "guest.update",
  name: "Update containers",
  description:
    "Update the packages of one or more LXC containers, or the app inside them. Each one is snapshotted first.",
  integration: "proxmox",
  input: Input,
  unavailable: (ctx) => notConfigured(ctx, "proxmox"),
  async plan(input, ctx) {
    const all = (await requireHttp(ctx, "proxmox").get("/cluster/resources", ProxmoxResources)).data;
    const snap = readSnapshot(ctx.db, "proxmox");
    const backups = snap?.id === "proxmox" ? (snap.data.backups?.guests ?? []) : [];
    const warnings = new Set<string>();
    const names: string[] = [];
    const full: string[] = [];
    const updating = updatingGuests(ctx.db);
    const steps = input.vmids.map((vmid): PlanStep => {
      const g = all.find((x) => x.vmid === vmid && x.type === "lxc");
      if (!g?.node) throw new PlanError(`container ${vmid} not found`, 404);
      const name = g.name ?? String(vmid);
      if (g.template === 1) throw new PlanError(`${name} is a template`);
      if (g.status !== "running") throw new PlanError(`${name} is ${g.status ?? "not running"}: start it first`, 409);
      const host = nodeExecutor(ctx.db, g.node);
      if ("error" in host) throw new PlanError(host.error, 409);
      const app = hostGuestUpdates(ctx.db, host.hostId)?.find((x) => x.vmid === vmid)?.app;
      if (input.scope === "app" && !app)
        throw new PlanError(`${name} was not installed by a community script, so its app cannot be updated from here`);
      names.push(name);
      if (updating.has(vmid))
        warnings.add(
          `Another update of ${name} is not done yet. This one starts by itself after it, but not if that one fails.`,
        );
      if (noRoom(g))
        full.push(
          `${name} has only ${Math.max(0, Math.round((g.maxdisk - g.disk) / 1e6))} MB of disk space left, so its update would fail. Make its disk bigger first, on ${g.node}: pct resize ${vmid} rootfs +2G`,
        );
      else if (input.scope === "app" && g.maxdisk > 0 && (g.disk / g.maxdisk) * 100 > APP_DISK_WARN_PCT)
        warnings.add(
          `The disk of ${name} is ${Math.round((g.disk / g.maxdisk) * 100)}% full. The app updater may skip it above ${APP_DISK_WARN_PCT}%.`,
        );
      if (lastFailedAt(ctx.db, host.hostId, vmid))
        warnings.add(
          `The last update of ${name} failed or was cut off, so it may be half updated. Consider going back first: pct listsnapshot ${vmid} shows the overwatch-preupdate snapshots. Once an update succeeds, the older ones are deleted.`,
        );
      for (const s of all)
        if (s.type === "storage" && s.node === g.node && s.maxdisk > 0 && s.disk / s.maxdisk > STORAGE_WARN_PCT / 100)
          warnings.add(
            `Storage ${s.storage ?? "?"} on ${g.node} is ${Math.round((s.disk / s.maxdisk) * 100)}% full. The snapshot keeps the old data there until the next update or until you delete it.`,
          );
      const b = backups.find((x) => x.vmid === vmid);
      if (!b?.lastOkAt || ctx.now().getTime() - Date.parse(b.lastOkAt) > BACKUP_STALE_DAYS * 86_400_000)
        warnings.add(
          `${name} has no backup from the last ${BACKUP_STALE_DAYS} days. The snapshot is on the same disk, so it does not replace one.`,
        );
      return {
        id: `update-${vmid}`,
        description: `Snapshot ${name} (CTID ${vmid}), then update ${input.scope === "os" ? "its packages" : `its app ${app?.slug ?? ""}`}. The log ends with the command to undo it.`,
        request: { kind: "executor", hostId: host.hostId, spec: { kind: "guest.update", vmid, scope: input.scope } },
      };
    });
    if (full.length > 0)
      throw new PlanError(
        `${full.join(". ")}${input.vmids.length > 1 ? ". Or leave it out of this update" : ""}.`,
        409,
      );
    if (input.scope === "app")
      warnings.add(
        "The community-scripts updater runs as root on the node and fetches the app's current script from GitHub.",
      );
    if (steps.length > 1)
      warnings.add(
        `Up to ${GUESTS_AT_ONCE} containers per machine are updated at the same time. One that fails does not stop the others.`,
      );
    const what = input.scope === "os" ? "packages" : "app";
    return {
      title: names.length === 1 ? `Update ${what} of ${names[0]}` : `Update ${what} of ${names.length} containers`,
      confirm: names.length === 1 ? (names[0] ?? "") : `update ${names.length} containers`,
      reclaim: null,
      warnings: [...warnings],
      steps,
    };
  },
});
