import { and, desc, eq, inArray, like, ne, notLike, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type AlignFix,
  type AlignGuest,
  type AlignmentView,
  type AlignProblem,
  type CaddyRoute,
  ExecutionResult,
  PlanStep,
} from "@overwatch/protocol";
import type { Snapshots } from "./attention.ts";
import type { Db } from "./db/client.ts";
import { actionPlans, heldRoutes } from "./db/schema.ts";
import type { Env, Lane } from "./env.ts";
import { unnamed } from "./integrations/proxmox/index.ts";
import { parseJson } from "./json.ts";
import { identityOf, laneSubnet, MAX_N, MIN_N, PLAN_OUI } from "./lanes.ts";

export type Records = {
  guests: NonNullable<Snapshots["proxmox"]>["guests"];
  keaReservations: NonNullable<Snapshots["opnsense"]>["keaReservations"];
  keaLeases: NonNullable<Snapshots["opnsense"]>["keaLeases"];
  arp?: NonNullable<Snapshots["opnsense"]>["arp"];
  caddy: Pick<NonNullable<Snapshots["opnsense"]>["caddy"], "routes" | "unrouted">;
};

/** Hostnames of Overwatch and its login: switching those off would lock the owner out of switching them on again. */
export function ownHostnames(env: Pick<Env, "publicUrl" | "oidc">): Set<string> {
  return new Set([env.publicUrl, ...(env.oidc ? [env.oidc.issuer] : [])].map((u) => new URL(u).hostname));
}

/** Whether a site block answers for one of those hostnames; `*.example.net` covers `auth.example.net`. */
export function carriesOwn(fqdn: string, own: ReadonlySet<string>): boolean {
  const site = fqdn.toLowerCase();
  return own.has(site) || (site.startsWith("*.") && [...own].some((h) => h.slice(h.indexOf(".")) === site.slice(1)));
}

const targetOf = (r: CaddyRoute) => `${r.hosts.join(", ") || "nothing"}${r.port ? `:${r.port}` : ""}`;

/**
 * Puts containers, DHCP reservations and Caddy routes side by side. The container leads: its CTID gives the address and
 * its name is what the reservation should say. Public hostnames are the owner's choice and never "wrong".
 */
export function computeAlignment(
  rec: Records,
  lanes: readonly Lane[],
  own: ReadonlySet<string>,
  held: ReadonlySet<string> = new Set(),
): Pick<AlignmentView, "guests" | "leftovers" | "notChecked"> {
  const all = rec.guests.filter((g) => !g.template);
  const lxc = all.filter((g) => g.type === "lxc");
  const routes = rec.caddy.routes ?? [];
  const notChecked: string[] = [];
  if (!rec.caddy.routes) notChecked.push("Caddy routes (the hub's OPNsense user needs Services: Caddy)");
  const unread = lxc.filter((g) => !g.config);
  if (unread.length > 0)
    notChecked.push(
      `routes and reservations without a container: the settings of ${unread.map((g) => g.name).join(", ")} could not be read`,
    );

  // Missing, it can make a route to a device with a fixed address look dead.
  if (!rec.arp) notChecked.push("devices on the network (the hub's OPNsense user needs Diagnostics: ARP Table)");

  const guestIps = new Set<string>();
  const guestMacs = new Set<string>();
  // Templates count: their ID and address stay taken.
  for (const g of rec.guests) {
    const id = identityOf(g.vmid, lanes);
    if (id) {
      guestMacs.add(id.mac);
      guestIps.add(id.ip);
    }
    if (g.config?.mac) guestMacs.add(g.config.mac);
    if (g.config?.ip) guestIps.add(g.config.ip);
  }
  // A device with a reservation of its own keeps its address, on or off.
  // A VM's MAC is not read, so its name has to do.
  const vmNames = new Set(all.filter((g) => g.type === "qemu").map((g) => g.name.toLowerCase()));
  const inUse = (r: Records["keaReservations"][number]) =>
    guestMacs.has(r.mac) || !r.mac.startsWith(PLAN_OUI) || vmNames.has(r.hostname?.toLowerCase() ?? "");
  for (const r of rec.keaReservations) if (inUse(r)) guestIps.add(r.ip);
  const addressOf = (c: { mac: string | null; ip: string | null }) =>
    c.ip ?? rec.keaReservations.find((r) => r.mac === c.mac)?.ip ?? null;
  /** Something else answers on this address now, such as a copy or a replacement of a stopped container. */
  const usedElsewhere = (ip: string, vmid: number, mac: string | null) =>
    all.some(
      (g) =>
        g.vmid !== vmid &&
        g.status !== "stopped" &&
        // One whose settings cannot be read, such as on an unreachable node, may be the one that has it.
        (g.config ? addressOf(g.config) === ip : g.type === "lxc"),
    ) || (rec.arp ?? []).some((a) => a.ip === ip && a.mac !== mac);

  const guests = lxc.flatMap((g): AlignGuest[] => {
    const c = g.config;
    if (!c) return [];
    const id = identityOf(g.vmid, lanes);
    const res = rec.keaReservations.find((r) => r.mac === c.mac);
    const ip = addressOf(c);
    const named = g.name !== unnamed(g.type, g.vmid);
    const mine = ip ? routes.filter((r) => r.hosts.includes(ip)) : [];
    const problems: AlignProblem[] = [];
    const add = (title: string, detail: string, fix: AlignFix | null, effect: AlignProblem["effect"] = "none") =>
      problems.push({ title, detail, fix, effect });

    if (id && (c.mac !== id.mac || c.vlan !== id.lane.vlan)) {
      const off = [
        c.mac !== id.mac ? `MAC ${c.mac ?? "unset"} instead of ${id.mac}` : null,
        c.vlan !== id.lane.vlan ? `VLAN ${c.vlan ?? "none"} instead of ${id.lane.vlan}` : null,
      ].filter((x) => x !== null);
      const ready = !c.ip && rec.keaReservations.some((r) => r.mac === id.mac && r.ip === id.ip);
      add(
        "Network differs from its ID",
        `CTID ${g.vmid} means ${id.ip}, but it has ${off.join(" and ")}.${ready ? "" : c.ip ? " Its address is set in the container itself: change both in Proxmox." : ` Reserve ${id.ip} for ${id.mac} first, or it loses its address.`}`,
        ready ? { kind: "set-network", vmid: g.vmid } : null,
        "restart",
      );
    }
    if (id && c.ip && c.ip !== id.ip)
      add("Fixed on another address", `CTID ${g.vmid} means ${id.ip}, but it is set to ${c.ip} in Proxmox.`, null);
    if (!res && !c.ip) {
      const taken = id && rec.keaReservations.find((r) => r.ip === id.ip);
      add(
        "No DHCP reservation",
        taken
          ? `${id.ip} is reserved for ${taken.hostname ?? taken.mac}, another MAC address.`
          : "It gets whatever address is free, so routes and firewall rules can point at the wrong machine.",
        named && id && c.mac === id.mac && !taken ? { kind: "add-reservation", vmid: g.vmid } : null,
      );
    }
    if (named && res && res.hostname?.toLowerCase() !== g.name.toLowerCase())
      add(`Reserved as ${res.hostname ?? "no name"}`, `The DHCP reservation of ${res.ip} should say ${g.name}.`, {
        kind: "rename-reservation",
        uuid: res.uuid,
      });
    if (res && id && c.mac === id.mac && res.ip !== id.ip)
      add("Reserved on another address", `CTID ${g.vmid} means ${id.ip}, but ${res.ip} is reserved for it.`, null);
    if (g.status === "stopped" && ip && !usedElsewhere(ip, g.vmid, c.mac))
      for (const r of mine) {
        if (!r.live || !r.hosts.every((h) => h === ip)) continue;
        add(
          `${r.fqdn} is on while it is stopped`,
          carriesOwn(r.fqdn, own)
            ? "Overwatch needs this name for itself or its login, so it never switches it off."
            : "Whatever gets this address next is published under that name.",
          carriesOwn(r.fqdn, own) ? null : { kind: "route-off", uuid: r.uuid },
        );
      }
    return [
      {
        vmid: g.vmid,
        name: g.name,
        node: g.node,
        status: g.status,
        mac: c.mac,
        ip,
        routes: mine.map((r) => ({ ...r, held: held.has(r.uuid), own: carriesOwn(r.fqdn, own) })),
        problems,
      },
    ];
  });

  const leftovers: AlignmentView["leftovers"] = [];
  const seen = [...rec.keaLeases, ...(rec.arp ?? [])];
  const inLane = (ip: string) => lanes.some((l) => ip.startsWith(laneSubnet(l.vlan).replace("0/24", "")));
  for (const r of routes) {
    // Another network, or a name instead of an address: nothing to compare it with.
    if (unread.length > 0 || r.hosts.length === 0 || !r.hosts.every(inLane)) continue;
    if (r.hosts.some((h) => guestIps.has(h) || seen.some((s) => s.ip === h))) continue;
    // Below the first container address live devices with a fixed address that no list mentions.
    const planned = r.hosts.every((h) => Number(h.split(".")[3]) >= MIN_N && Number(h.split(".")[3]) <= MAX_N);
    leftovers.push({
      what: "route",
      name: r.fqdn,
      problem: {
        title: `${r.live ? "Points" : "Is off and points"} at ${targetOf(r)}, where no container is`,
        detail: planned
          ? "The next container that gets this address is published under this name."
          : "Overwatch knows no container or device there. Check that it is not a device with a fixed address first.",
        fix: carriesOwn(r.fqdn, own) ? null : { kind: "delete-route", uuid: r.uuid },
        effect: "delete",
      },
    });
  }
  for (const s of rec.caddy.unrouted ?? [])
    leftovers.push({
      what: "hostname",
      name: s.fqdn,
      problem: {
        title: "Has no route",
        detail: "The name is still in Caddy, but nothing is set up behind it.",
        fix: carriesOwn(s.fqdn, own) ? null : { kind: "delete-hostname", uuid: s.uuid },
        effect: "delete",
      },
    });
  // Without every container's MAC, one that is in use could look abandoned.
  if (unread.length === 0)
    for (const r of rec.keaReservations) {
      if (inUse(r)) continue;
      const active = seen.some((s) => s.mac === r.mac);
      leftovers.push({
        what: "reservation",
        name: r.hostname ?? r.ip,
        problem: {
          title: `${r.ip} is reserved, but no container has its MAC address`,
          detail: active
            ? `${r.mac} was on the network recently, so it is not offered for removal yet.`
            : `${r.mac} belongs to no container on any node.`,
          fix: active ? null : { kind: "delete-reservation", uuid: r.uuid },
          effect: "delete",
        },
      });
    }
  return { guests, leftovers, notChecked };
}

/**
 * Changes a plan saved, or may have saved, on the firewall without a later plan having applied them. A save that failed
 * counts: its answer can be lost while the change went through, and applying once too often does no harm.
 */
export function unapplied(db: Db): AlignmentView["unapplied"] {
  const services = [
    { service: "kea", saves: /-reservation-/ },
    { service: "caddy", saves: /^(route|delete-route|delete-hostname)-/ },
  ] as const;
  return services.flatMap(({ service, saves }) => {
    const apply = `${service}-apply`;
    const last = db
      .select({
        id: actionPlans.id,
        title: actionPlans.title,
        execution: actionPlans.execution,
        steps: actionPlans.steps,
      })
      .from(actionPlans)
      .where(
        and(
          eq(actionPlans.actionId, "homelab.align"),
          inArray(actionPlans.status, ["succeeded", "failed"]),
          like(actionPlans.steps, `%"${apply}"%`),
          // Failed retries of only the apply say nothing new, and would push the plan that saved out of the limit.
          or(ne(actionPlans.status, "failed"), notLike(actionPlans.input, '{"fixes":[{"kind":"apply"%')),
        ),
      )
      // When it ran, not when it was planned: a plan can wait for its confirmation while another one runs.
      .orderBy(desc(sql`json_extract(${actionPlans.execution}, '$.startedAt')`))
      .limit(50)
      .all()
      .find((p) => {
        const results = p.execution ? parseJson(p.execution, ExecutionResult).steps : [];
        const status = new Map(results.map((x) => [x.stepId, x.status]));
        // Interrupted: the step it was at has no result at all.
        const sent = (id: string) => (status.has(id) ? status.get(id) !== "skipped" : status.has("internal"));
        if (status.get(apply) === "ok") return true;
        return parseJson(p.steps, z.array(PlanStep)).some((x) => saves.test(x.id) && sent(x.id));
      });
    if (!last?.execution) return [];
    const applied = parseJson(last.execution, ExecutionResult).steps.some(
      (x) => x.stepId === apply && x.status === "ok",
    );
    return applied ? [] : [{ service, planId: last.id, title: last.title }];
  });
}

export function buildAlignment(
  db: Db,
  snap: Snapshots,
  env: Pick<Env, "publicUrl" | "oidc" | "site" | "dryRun">,
): AlignmentView {
  const holds = new Map(
    db
      .select()
      .from(heldRoutes)
      .all()
      .map((h) => [h.uuid, h.state]),
  );
  const held = new Set([...holds].flatMap(([uuid, state]) => (state === "owner" ? [] : [uuid])));
  const following = !env.dryRun;
  const { proxmox: pve, opnsense: opn } = snap;
  const missing = [pve ? null : "Proxmox", opn ? null : "OPNsense"].filter((x) => x !== null);
  const view =
    pve && opn
      ? computeAlignment({ guests: pve.guests, ...opn }, env.site.lanes, ownHostnames(env), held)
      : { guests: [], leftovers: [], notChecked: missing.map((m) => `anything: ${m} has not been read yet`) };
  // Switched off from here it would stay off when the container runs again, so that is left to the follower.
  const later = (p: AlignProblem): AlignProblem =>
    following && p.fix?.kind === "route-off"
      ? {
          ...p,
          fix: null,
          detail: holds.has(p.fix.uuid)
            ? "You switched it on yourself, so it stays on until the container has run again."
            : "Overwatch switches it off once the container has been stopped for 15 minutes, and on again when it runs.",
        }
      : p;
  return {
    ...view,
    guests: view.guests.map((g) => ({ ...g, problems: g.problems.map(later) })),
    unapplied: unapplied(db),
    following,
  };
}
