import { z } from "zod";
import { AlignFix, alignFixKey, type PlanStep } from "@overwatch/protocol";
import { carriesOwn, computeAlignment, ownHostnames } from "../alignment.ts";
import { field, OPNSENSE, readRecords, Rows } from "../integrations/opnsense/index.ts";
import { readGuests } from "../integrations/proxmox/index.ts";
import { updatingGuests } from "../jobs.ts";
import type { Json } from "../json.ts";
import { identityOf, laneSubnet } from "../lanes.ts";
import { defineAction, notConfigured, PlanError, requireHttp } from "./types.ts";

const LxcNet = z.object({ data: z.looseObject({ net0: z.string() }) });

/** Same settings, other MAC and VLAN: `name=eth0,bridge=vmbr2,hwaddr=...,ip=dhcp,tag=6,type=veth`. */
export function withNetwork(net0: string, mac: string, vlan: number): string {
  const rest = net0.split(",").filter((p) => !/^(hwaddr|tag)=/.test(p));
  return [...rest, `hwaddr=${mac}`, `tag=${vlan}`].join(",");
}

export const align = defineAction({
  id: "homelab.align",
  name: "Align containers, DHCP and routes",
  description: "Correct or remove DHCP reservations and Caddy routes so they match the containers.",
  integration: "opnsense",
  input: z.object({ fixes: z.array(AlignFix).min(1).max(200) }),
  unavailable: (ctx) => notConfigured(ctx, "proxmox", "opnsense"),
  async plan(input, ctx) {
    const pve = requireHttp(ctx, "proxmox");
    const opn = requireHttp(ctx, "opnsense");
    const { lanes } = ctx.env.site;
    // Read now, not from the last poll: a record that is gone would be created again by writing to it.
    const [guests, records] = await Promise.all([readGuests(pve), readRecords(opn)]);
    const own = ownHostnames(ctx.env);
    const view = computeAlignment({ guests, ...records }, lanes, own);
    const routes = new Map(records.caddy.routes.map((r) => [r.uuid, r]));
    const offered = new Set(
      [...view.guests.flatMap((g) => g.problems), ...view.leftovers.map((l) => l.problem)].flatMap((p) =>
        p.fix ? [alignFixKey(p.fix)] : [],
      ),
    );
    const fixes = [...new Map(input.fixes.map((f) => [alignFixKey(f), f])).values()];
    const deleting = new Set(fixes.flatMap((f) => (f.kind === "delete-route" ? [f.uuid] : [])));

    const warnings: string[] = [];
    const [kea, network, caddy]: [PlanStep[], PlanStep[], PlanStep[]] = [[], [], []];
    const step = (
      list: PlanStep[],
      target: "opnsense" | "proxmox",
      method: "POST" | "PUT",
      id: string,
      path: string,
      description: string,
      body: Json = {},
    ) =>
      list.push({
        id,
        description,
        request: { kind: "http", target, method, path, query: {}, contentType: "json", body },
      });
    const guestOf = (vmid: number) => {
      const g = guests.find((x) => x.vmid === vmid);
      const id = identityOf(vmid, lanes);
      if (!g?.config || !id) throw new PlanError(`Container ${vmid} not found`, 404);
      return { g, id, config: g.config };
    };
    const reservationOf = (uuid: string) => {
      const r = records.keaReservations.find((x) => x.uuid === uuid);
      if (!r) throw new PlanError("That reservation is gone. Reload the page.", 409);
      return r;
    };
    const gone = (what: string) => new PlanError(`${what} is no longer needed or possible. Reload the page.`, 409);

    const subnets = fixes.some((f) => f.kind === "add-reservation")
      ? (await opn.get(OPNSENSE.keaSubnets, Rows)).rows
      : [];

    for (const f of fixes) {
      if (f.kind === "apply") continue;
      const key = alignFixKey(f);
      if (f.kind === "route-off" || f.kind === "route-on") {
        const r = routes.get(f.uuid);
        if (!r) throw gone("Changing that route");
        if (f.kind === "route-off" && carriesOwn(r.fqdn, own))
          throw new PlanError(`${r.fqdn} is Overwatch's own address or its login: switching it off would lock you out`);
        const on = f.kind === "route-on";
        step(
          caddy,
          "opnsense",
          "POST",
          `${f.kind}-${f.uuid}`,
          `/caddy/reverse_proxy/toggle_handle/${f.uuid}/${on ? 1 : 0}`,
          `Switch ${on ? "on" : "off"} the route ${r.fqdn} to ${r.hosts.join(", ")}${r.port ? `:${r.port}` : ""}`,
        );
        continue;
      }
      // Everything else must still be what the page would offer now.
      if (!offered.has(key)) throw gone(`"${f.kind.replace("-", " ")}"`);
      if (f.kind === "delete-route") {
        const r = routes.get(f.uuid);
        if (!r) throw gone("Removing that route");
        step(
          caddy,
          "opnsense",
          "POST",
          `${f.kind}-${f.uuid}`,
          `/caddy/reverse_proxy/del_handle/${f.uuid}`,
          `Delete the route ${r.fqdn} to ${r.hosts.join(", ")}${r.port ? `:${r.port}` : ""}`,
        );
        const siblings = records.caddy.routes.filter((x) => x.subdomain === r.subdomain && !deleting.has(x.uuid));
        const id = `delete-hostname-${r.subdomain}`;
        if (r.subdomain && siblings.length === 0 && !caddy.some((s) => s.id === id))
          step(
            caddy,
            "opnsense",
            "POST",
            id,
            `/caddy/reverse_proxy/del_subdomain/${r.subdomain}`,
            `Delete the hostname ${r.fqdn}: nothing else uses it`,
          );
      } else if (f.kind === "delete-hostname") {
        const s = records.caddy.unrouted.find((x) => x.uuid === f.uuid);
        step(
          caddy,
          "opnsense",
          "POST",
          `${f.kind}-${f.uuid}`,
          `/caddy/reverse_proxy/del_subdomain/${f.uuid}`,
          `Delete the hostname ${s?.fqdn ?? f.uuid}`,
        );
      } else if (f.kind === "delete-reservation") {
        const r = reservationOf(f.uuid);
        step(
          kea,
          "opnsense",
          "POST",
          `${f.kind}-${f.uuid}`,
          `/kea/dhcpv4/del_reservation/${f.uuid}`,
          `Delete the DHCP reservation ${r.hostname ?? "without a name"} (${r.ip}, ${r.mac})`,
        );
      } else if (f.kind === "rename-reservation") {
        const r = reservationOf(f.uuid);
        const g = guests.find((x) => x.config?.mac === r.mac);
        if (!g) throw gone("Renaming that reservation");
        const old = r.hostname?.toLowerCase();
        const byName = records.caddy.routes.filter((x) =>
          x.hosts.some((h) => /[a-z]/i.test(h) && h.split(".")[0]?.toLowerCase() === old),
        );
        if (old && byName.length > 0)
          warnings.push(
            `${byName.map((x) => x.fqdn).join(", ")} may reach this container by its old name ${old}. Point it at ${r.ip} first.`,
          );
        step(
          kea,
          "opnsense",
          "POST",
          `${f.kind}-${f.uuid}`,
          `/kea/dhcpv4/set_reservation/${f.uuid}`,
          `Rename the DHCP reservation of ${r.ip} from ${r.hostname ?? "no name"} to ${g.name}`,
          { reservation: { hostname: g.name } },
        );
      } else if (f.kind === "add-reservation") {
        const { g, id } = guestOf(f.vmid);
        const cidr = laneSubnet(id.lane.vlan);
        const subnet = subnets.find((s) => field(s, "subnet") === cidr);
        if (!subnet) throw new PlanError(`Kea has no subnet ${cidr}`, 409);
        step(
          kea,
          "opnsense",
          "POST",
          `${f.kind}-${f.vmid}`,
          "/kea/dhcpv4/add_reservation",
          `Reserve ${id.ip} for ${g.name} in DHCP (${id.mac})`,
          { reservation: { subnet: subnet.uuid, ip_address: id.ip, hw_address: id.mac, hostname: g.name } },
        );
      } else {
        const { g, id, config } = guestOf(f.vmid);
        if (updatingGuests(ctx.db).has(f.vmid))
          throw new PlanError(`${g.name} is being updated now. Try again later.`, 409);
        const path = `/nodes/${encodeURIComponent(g.node)}/lxc/${g.vmid}`;
        const { net0 } = (await pve.get(`${path}/config`, LxcNet)).data;
        step(
          network,
          "proxmox",
          "PUT",
          `${f.kind}-${f.vmid}`,
          `${path}/config`,
          `Set ${g.name} to MAC ${id.mac} and VLAN ${id.lane.vlan}`,
          { net0: withNetwork(net0, id.mac, id.lane.vlan) },
        );
        if (g.status === "running")
          step(network, "proxmox", "POST", `restart-${f.vmid}`, `${path}/status/reboot`, `Restart ${g.name}`);
        const row = view.guests.find((x) => x.vmid === f.vmid);
        if (config.mac !== id.mac && row?.ip && row.ip !== id.ip)
          warnings.push(
            `${g.name} moves from ${row.ip} to ${id.ip}${row.routes.length > 0 ? `: ${row.routes.map((r) => r.fqdn).join(", ")} still point at the old address` : ""}.`,
          );
      }
    }
    const again = new Set(fixes.flatMap((f) => (f.kind === "apply" ? [f.service] : [])));
    if (kea.length > 0 || again.has("kea"))
      step(kea, "opnsense", "POST", "kea-apply", "/kea/service/reconfigure", "Apply the DHCP changes");
    if (caddy.length > 0 || again.has("caddy"))
      step(caddy, "opnsense", "POST", "caddy-apply", "/caddy/service/reconfigure", "Apply the Caddy changes");
    if (fixes.some((f) => f.kind === "rename-reservation"))
      warnings.push("Local names that follow DHCP change along with a reservation.");
    const deletions = fixes.filter((f) => f.kind.startsWith("delete-")).length;
    // Networks last: they need a Proxmox right the hub may lack, which must not hold up the routes.
    const steps = [...kea, ...caddy, ...network];
    const only = steps[0];
    return {
      title:
        fixes.length === 1 && only
          ? only.description
          : `Align ${fixes.length} records${deletions > 0 ? `, ${deletions} of them deleted` : ""}`,
      confirm: deletions > 0 ? `delete ${deletions}` : "align",
      reclaim: null,
      warnings,
      steps,
    };
  },
});
