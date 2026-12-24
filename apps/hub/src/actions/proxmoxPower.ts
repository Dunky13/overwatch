import { z } from "zod";
import { updatingGuests } from "../jobs.ts";
import { ProxmoxResources } from "../integrations/proxmox/index.ts";
import { defineAction, notConfigured, PlanError, requireHttp } from "./types.ts";

const Input = z.object({
  vmid: z.number().int().min(100).max(999_999_999),
  op: z.enum(["start", "shutdown", "reboot"]),
});

const VERB = { start: "Start", shutdown: "Shut down", reboot: "Restart" } as const;

export const proxmoxPower = defineAction({
  id: "proxmox.power",
  name: "Proxmox power",
  description: "Start, shut down or reboot a VM or LXC.",
  integration: "proxmox",
  input: Input,
  unavailable: (ctx) => notConfigured(ctx, "proxmox"),
  async plan(input, ctx) {
    const guests = (await requireHttp(ctx, "proxmox").get("/cluster/resources", ProxmoxResources, { type: "vm" })).data;
    const g = guests.find((x) => x.vmid === input.vmid);
    if (!g || !g.node || (g.type !== "qemu" && g.type !== "lxc"))
      throw new PlanError(`guest ${input.vmid} not found`, 404);
    if (g.template === 1) throw new PlanError(`${input.vmid} is a template`);
    const name = g.name ?? String(input.vmid);
    if (updatingGuests(ctx.db).has(input.vmid))
      throw new PlanError(`${name} is being updated now. Wait until that is done, or it may break halfway.`, 409);
    const warnings: string[] = [];
    if (input.op === "start" && g.status === "running") warnings.push(`${name} is already running.`);
    if (input.op !== "start" && g.status !== "running") warnings.push(`${name} is ${g.status}, not running.`);
    const description = `${VERB[input.op]} ${name} (${g.type === "lxc" ? "LXC" : "VM"} ${input.vmid} on ${g.node})`;
    return {
      title: description,
      confirm: name,
      reclaim: null,
      warnings,
      steps: [
        {
          id: input.op,
          description,
          request: {
            kind: "http",
            target: "proxmox",
            method: "POST",
            path: `/nodes/${g.node}/${g.type}/${input.vmid}/status/${input.op}`,
            query: {},
            contentType: "json",
          },
        },
      ],
    };
  },
});
