import { z } from "zod";
import { unpackSnapshots } from "../attention.ts";
import { VzdumpTask } from "../integrations/proxmox/backups.ts";
import { ProxmoxResources } from "../integrations/proxmox/index.ts";
import { readSnapshot } from "../integrations/store.ts";
import { updatingGuests } from "../jobs.ts";
import { defineAction, notConfigured, PlanError, requireHttp } from "./types.ts";

const Running = z.object({ data: z.array(VzdumpTask) });
const Permissions = z.object({ data: z.record(z.string(), z.record(z.string(), z.number())) });

export const backupNow = defineAction({
  id: "proxmox.backup-now",
  name: "Back up now",
  description: "Start one backup of a container or VM, to the storage its backups already go to.",
  integration: "proxmox",
  input: z.object({ vmid: z.number().int().min(100).max(999_999_999) }),
  unavailable: (ctx) => notConfigured(ctx, "proxmox"),
  async plan({ vmid }, ctx) {
    const pve = requireHttp(ctx, "proxmox");
    const g = (await pve.get("/cluster/resources", ProxmoxResources, { type: "vm" })).data.find((x) => x.vmid === vmid);
    if (!g?.node) throw new PlanError(`${vmid} not found in Proxmox`, 404);
    const name = g.name ?? String(vmid);
    if (g.template === 1) throw new PlanError(`${name} is a template`);
    if (updatingGuests(ctx.db).has(vmid))
      throw new PlanError(`${name} is being updated now. Back it up when that is done.`, 409);
    const active = await pve
      .get(`/nodes/${g.node}/tasks`, Running, { typefilter: "vzdump", source: "active" })
      .catch(() => null);
    if (active?.data.some((t) => t.endtime === undefined))
      throw new PlanError(`A backup is already running on ${g.node}. Try again when it is done.`, 409);
    const known = unpackSnapshots([readSnapshot(ctx.db, "proxmox")].filter((s) => s !== null)).proxmox?.backups;
    const jobs = known?.jobs.filter((j) => j.vmids.includes(vmid)) ?? [];
    const storage =
      (jobs.find((j) => j.enabled && j.storage) ?? jobs.find((j) => j.storage))?.storage ??
      known?.guests.find((x) => x.vmid === vmid)?.lastOkStorage;
    if (!storage)
      throw new PlanError(`Overwatch does not know where backups of ${name} go. Add it to a backup job first.`);
    // Asked before the button is there: a refusal halfway would only say "HTTP 403".
    const path = `/storage/${storage}`;
    const may = await pve.get("/access/permissions", Permissions, { path }).catch(() => null);
    // The number says whether the right also counts for what is below the path: 0 is still a right.
    if (may && !("Datastore.AllocateSpace" in (may.data[path] ?? {})))
      throw new PlanError(
        `Overwatch may not write backups to ${storage} yet. In Proxmox, give its account the role PVEDatastoreUser on ${path}, then try again.`,
        409,
      );
    return {
      title: `Start a backup of ${name}`,
      confirm: name,
      reclaim: null,
      warnings: [
        `Overwatch only starts it. Whether it worked shows on the page of ${name} when it has finished, which can take a while.`,
        ...(g.status === "running"
          ? [`If its disk cannot make snapshots, ${name} stands still for part of the backup.`]
          : []),
      ],
      steps: [
        {
          id: "backup",
          description: `Back up ${name} (${g.type === "lxc" ? "LXC" : "VM"} ${vmid} on ${g.node}) to ${storage}. Older backups stay`,
          request: {
            kind: "http",
            target: "proxmox",
            method: "POST",
            path: `/nodes/${g.node}/vzdump`,
            query: {},
            // remove: 0 keeps older backups. Proxmox's default would clean up by the storage's own rules.
            body: { vmid: String(vmid), storage, mode: "snapshot", compress: "zstd", remove: 0 },
            contentType: "json",
          },
        },
      ],
    };
  },
});
