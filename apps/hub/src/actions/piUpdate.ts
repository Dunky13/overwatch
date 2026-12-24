import { z } from "zod";
import type { PlanStep } from "@overwatch/protocol";
import { hosts } from "../db/schema.ts";
import { listHosts, parseRoles } from "../integrations/daemons/hosts.ts";
import { readSnapshot } from "../integrations/store.ts";
import { piUpdates } from "../piUpdates.ts";
import { defineAction, PlanError } from "./types.ts";

export const piUpdate = defineAction({
  id: "pi.update",
  name: "Update Raspberry Pis",
  description:
    "Install the package updates waiting on one or more Raspberry Pis, one Pi at a time. A Pi that is off does it when it is next on.",
  integration: "daemons",
  input: z.object({
    hostIds: z
      .array(z.uuid())
      .min(1)
      .max(50)
      .refine((v) => new Set(v).size === v.length, "each Pi may appear once"),
  }),
  unavailable: (ctx) =>
    ctx.db
      .select()
      .from(hosts)
      .all()
      .some((h) => parseRoles(h).includes("pi"))
      ? null
      : "Pair a machine with the pi role first",
  async plan(input, ctx) {
    const machines = listHosts(ctx.db, ctx.now());
    const all = piUpdates(ctx.db, machines);
    const busy = all.find((p) => p.job?.state === "running");
    if (busy) throw new PlanError(`${busy.name} is installing updates now: wait until it is done`, 409);
    // Never stack rollouts: a k3s upgrade may have taken the other always-on node out.
    const snap = readSnapshot(ctx.db, "k3s");
    const upgrading = snap?.id === "k3s" ? (snap.data.upgradePlans ?? []).flatMap((p) => p.applying) : [];
    if (upgrading.length > 0) throw new PlanError(`Wait until the upgrade of ${upgrading.join(", ")} is done`, 409);
    const picked = input.hostIds
      .map((id) => {
        const p = all.find((x) => x.hostId === id);
        if (!p) throw new PlanError("No such Raspberry Pi", 404);
        if (p.blocked) throw new PlanError(p.blocked.reason, 409);
        if (p.job?.state === "waiting") throw new PlanError(`${p.name} is already waiting for its update`, 409);
        return p;
      })
      // The ones that are on first, and the one that runs the cluster only after the others went well.
      .toSorted(
        (a, b) =>
          Number(b.online) - Number(a.online) ||
          Number(a.controlPlane) - Number(b.controlPlane) ||
          a.name.localeCompare(b.name),
      );
    const inCluster = picked.filter(
      (p) => p.online && machines.some((m) => m.summary.id === p.hostId && m.summary.roles.includes("k3s")),
    );
    if (inCluster.length > 1 && !all.some((p) => p.controlPlane))
      throw new PlanError(
        "Overwatch cannot see now which Pi runs the cluster, and that one must go last. Check the k3s integration, or update them one by one",
        409,
      );
    const off = picked.filter((p) => !p.online).map((p) => p.name);
    const removing = picked.flatMap((p) =>
      p.check?.ok && p.check.removes.length > 0 ? [`${p.name}: ${p.check.removes.join(", ")}`] : [],
    );
    const server = picked.find((p) => p.controlPlane && p.online);
    const [first] = picked;
    return {
      title: picked.length === 1 && first ? `Update ${first.name}` : `Update ${picked.length} Raspberry Pis`,
      confirm: picked.length === 1 && first ? first.name : `update ${picked.length} Pis`,
      reclaim: null,
      warnings: [
        "There is no automatic way back. To have one, first make a snapshot of the Pi's folder on the NAS (see docs/operations.md).",
        "Keep the power and the NAS on until it is done. A Pi that is updating refuses to shut down.",
        "The Pi itself is not restarted. Services that get an update may restart for a moment; other running programs use the new versions after the Pi's next restart.",
        "A Pi that boots from the network keeps its kernel, because the kernel comes from the NAS.",
        ...(removing.length > 0
          ? [`Packages that get removed, mostly replaced by a newer one: ${removing.join("; ")}.`]
          : []),
        ...(server ? [`${server.name} runs the cluster, so it goes last of the Pis that are on.`] : []),
        ...(off.length > 0
          ? [
              `Off now: ${off.join(", ")}. ${off.length === 1 ? "It updates" : "They update, one at a time,"} by ${off.length === 1 ? "itself" : "themselves"} when next on. You can still take that back on the Cluster page.`,
            ]
          : []),
        ...(picked.length > 1 ? ["The first failure stops the rest."] : []),
      ],
      steps: picked.map((p): PlanStep => {
        const n = p.check?.ok ? p.check.pending : null;
        const what = n ? `${n} waiting ${n === 1 ? "update" : "updates"}` : "all waiting updates";
        return {
          id: `update-${p.hostId}`,
          description: p.online
            ? `Install ${what} on ${p.name}.`
            : `Leave the update ready for ${p.name}, for when it is next on.`,
          request: {
            kind: "executor",
            hostId: p.hostId,
            spec: { kind: "host.update" },
            ...(p.online ? {} : { whenOn: true }),
          },
        };
      }),
    };
  },
});
