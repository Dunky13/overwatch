import { z } from "zod";
import { Included } from "../integrations/proxmox/backups.ts";
import { ProxmoxResources } from "../integrations/proxmox/index.ts";
import { BackupJob } from "./communityScripts.ts";
import { defineAction, notConfigured, PlanError, requireHttp } from "./types.ts";

const BackupJobs = z.object({ data: z.array(z.looseObject({ id: z.string(), storage: z.string().optional() })) });

export const backupJob = defineAction({
  id: "proxmox.backup-job",
  name: "Change a backup job",
  description: "Switch on a scheduled backup job in Proxmox, or add containers and VMs to it.",
  integration: "proxmox",
  input: z.object({
    // Starts with a letter or digit, so an id can never be a path step like "..".
    jobId: z.string().regex(/^[A-Za-z0-9][\w.-]{0,127}$/),
    enable: z.boolean().default(false),
    addVmids: z.array(z.number().int().min(100).max(999_999_999)).max(200).default([]),
  }),
  unavailable: (ctx) => notConfigured(ctx, "proxmox"),
  async plan({ jobId, enable, addVmids }, ctx) {
    if (!enable && addVmids.length === 0) throw new PlanError("Nothing to change");
    const pve = requireHttp(ctx, "proxmox");
    const path = `/cluster/backup/${encodeURIComponent(jobId)}`;
    const job = (await pve.get(path, BackupJob)).data;
    const on = job.enabled !== 0;
    const guests = (await pve.get("/cluster/resources", ProxmoxResources, { type: "vm" })).data;
    const selectsAll = job.all === 1 || job.all === true || Boolean(job.pool);
    const members = (job.vmid ?? "").split(",").flatMap((s) => (s.trim() ? [s.trim()] : []));
    const added = [...new Set(addVmids)].filter((v) => !members.includes(String(v)));
    if (!enable && added.length === 0) throw new PlanError(`Already in ${jobId}: nothing to change`);
    if (added.length > 0 && selectsAll) throw new PlanError(`${jobId} picks its members itself ("all" or a pool)`);
    const nodes = new Set<string>();
    let vm = false;
    const names = added.map((vmid) => {
      const g = guests.find((x) => x.vmid === vmid);
      if (!g?.node) throw new PlanError(`${vmid} not found in Proxmox`, 404);
      if (g.template === 1) throw new PlanError(`${g.name ?? vmid} is a template`);
      if (job.node && g.node !== job.node)
        throw new PlanError(`${jobId} only runs on ${job.node}, but ${g.name ?? vmid} is on ${g.node}`);
      nodes.add(g.node);
      vm ||= g.type === "qemu";
      return g.name ?? String(vmid);
    });
    const warnings: string[] = [];
    if (enable && on) warnings.push(`${jobId} is already on.`);
    if (!enable && !on) warnings.push(`${jobId} is switched off: nothing is backed up until you switch it on.`);
    // Proxmox's own answer, so "all", pools, exclusions and a job bound to one node count as they really work.
    // It only feeds a warning, so failing to read it must not keep a job from being switched on.
    const included = await pve.get(`${path}/included_volumes`, Included).catch(() => null);
    if (included) {
      const covered = new Set([...included.data.children.map((c) => c.id), ...added]);
      const left = guests.filter((g) => g.template !== 1 && g.vmid && !covered.has(g.vmid)).length;
      if (left > 0)
        warnings.push(
          `${left} other containers and VMs that Overwatch can see are not in ${jobId}: it does not back them up.`,
        );
    } else warnings.push(`Overwatch could not read what ${jobId} covers: check in Proxmox who is left out.`);
    if (nodes.size > 0)
      warnings.push(
        `The backups go to ${job.storage ?? "the default storage"}: it needs the room, and ${[...nodes].join(" and ")} must be able to reach it.`,
      );
    if (vm) warnings.push("Do not add a VM that holds the backup storage itself: it would back itself up onto itself.");
    // The storage is easier to type than Proxmox's generated id, as long as it names one job.
    const all = await pve.get("/cluster/backup", BackupJobs).catch(() => null);
    const alone = all?.data.every((j) => j.id === jobId || j.storage !== job.storage) ?? false;
    const confirm = alone && job.storage ? job.storage : jobId;
    const what = [enable ? "switch it on" : null, names.length > 0 ? `add ${names.join(", ")}` : null].filter(
      (x) => x !== null,
    );
    return {
      title: `Backups to ${job.storage ?? jobId}: ${enable ? "switch on" : ""}${enable && names.length ? " and " : ""}${names.length ? `add ${names.length} ${vm ? "containers and VMs" : names.length === 1 ? "container" : "containers"}` : ""}`,
      confirm,
      reclaim: null,
      warnings,
      steps: [
        {
          id: "change",
          description: `In the job to ${job.storage ?? "the default storage"}${job.schedule ? ` (${job.schedule})` : ""}, ${jobId}: ${what.join(" and ")}${enable || on ? ". It runs at its next scheduled time" : ""}`,
          request: {
            kind: "http",
            target: "proxmox",
            method: "PUT",
            path,
            query: {},
            body: {
              ...(enable ? { enabled: 1 } : {}),
              ...(added.length > 0 ? { vmid: [...members, ...added].join(",") } : {}),
            },
            contentType: "json",
            ...(added.length > 0 ? { addToList: { field: "vmid", values: added.map(String) } } : {}),
          },
        },
      ],
    };
  },
});
