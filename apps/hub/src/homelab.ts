import {
  GuestUpdatesSample,
  type Finding,
  type GuestUpdates,
  type GuestUpdateView,
  type HomelabView,
  type LaneView,
} from "@overwatch/protocol";
import { nodeExecutor, nodeMirror } from "./actions/mirror.ts";
import { stripV } from "./appReleases.ts";
import type { Snapshots } from "./attention.ts";
import type { Db } from "./db/client.ts";
import { hostFindings, uncheckedHosts } from "./hostSecurity.ts";
import { acknowledgedFindings, appReleases, wakeDevices } from "./db/schema.ts";
import type { Env, Lane } from "./env.ts";
import { type listHosts, readSection } from "./integrations/daemons/hosts.ts";
import { buildAlignment } from "./alignment.ts";
import { allocate, identityOf, laneSubnet, MAX_N, MIN_N, PLAN_OUI } from "./lanes.ts";

type Hosts = Pick<ReturnType<typeof listHosts>[number], "sections" | "summary">[];

export function hostGuestUpdates(db: Db, hostId: string): GuestUpdates[] | null {
  const s = readSection(db, hostId, "guestUpdates", GuestUpdatesSample);
  return s?.ok ? s.guests : null;
}

// ---------- lanes ----------

function lanesView(db: Db, snap: Snapshots, lanes: readonly Lane[]): LaneView[] {
  const used = new Set(snap.proxmox?.guests.map((g) => g.vmid));
  const reservations = (snap.opnsense?.keaReservations ?? []).map((r) => ({ ...r, subnet: null }));
  return lanes.map((l) => {
    const mirror = nodeMirror(db, l.node);
    let next: LaneView["next"] = null;
    let full: string | null = null;
    if (snap.proxmox && snap.opnsense) {
      try {
        const a = allocate(l.vlan, used, reservations);
        next = { ctid: a.ctid, ip: a.ip, mac: a.mac, reclaims: a.reclaim ? (a.reclaim.hostname ?? a.ip) : null };
      } catch (e) {
        full = e instanceof Error ? e.message : String(e);
      }
    }
    return {
      node: l.node,
      vlan: l.vlan,
      bridge: l.bridge,
      subnet: laneSubnet(l.vlan),
      next,
      apps: "error" in mirror ? [] : mirror.apps,
      unavailable:
        "error" in mirror
          ? mirror.error
          : (full ?? (next ? null : "Proxmox and OPNsense have not both been polled yet.")),
    };
  });
}

// ---------- updates ----------

function updatesView(db: Db, snap: Snapshots, hosts: Hosts): HomelabView["updates"] {
  const releases = new Map(
    db
      .select()
      .from(appReleases)
      .all()
      .map((r) => [r.repo, r]),
  );
  const guests: GuestUpdateView[] = [];
  const unchecked: HomelabView["updates"]["unchecked"] = [];
  for (const { node } of snap.proxmox?.nodes ?? []) {
    const lxcs = (snap.proxmox?.guests ?? []).filter(
      (g) => g.node === node && g.type === "lxc" && !g.template && g.status === "running",
    );
    if (lxcs.length === 0) continue;
    const host = nodeExecutor(db, node);
    const section = "error" in host ? null : hosts.find((h) => h.summary.id === host.hostId)?.sections.guestUpdates;
    if ("error" in host || !section?.ok) {
      const reason =
        "error" in host ? host.error : section && !section.ok ? section.error : "The first check has not finished yet.";
      const oldDaemon = "error" in host ? host.oldDaemon : undefined;
      unchecked.push({ node, guests: lxcs.length, reason, ...(oldDaemon ? { oldDaemon } : {}) });
      continue;
    }
    for (const g of lxcs) {
      const u = section.guests.find((x) => x.vmid === g.vmid);
      if (!u) continue; // started after the last check
      const r = u.app?.repo ? releases.get(u.app.repo) : undefined;
      const latest = r?.version && r.url ? { version: r.version, url: r.url } : null;
      const current = u.app?.version;
      guests.push({
        ...u,
        node,
        name: g.name,
        checkedAt: section.checkedAt,
        latest,
        appUpdate: latest !== null && Boolean(current) && stripV(current ?? "") !== latest.version,
      });
    }
  }
  return { guests, unchecked };
}

// ---------- findings: apps and containers that are not set up the way they should be ----------

const SECURITY_SERVICES = /^(crowdsec|suricata|ids|zenarmor|maltrail)/i;

export function computeFindings(
  snap: Pick<Snapshots, "proxmox" | "opnsense">,
  lanes: readonly Lane[],
): Omit<Finding, "acknowledged">[] {
  const out: Omit<Finding, "acknowledged">[] = [];
  const guests = (snap.proxmox?.guests ?? []).filter((g) => !g.template);
  const opn = snap.opnsense;

  const known = new Set([...(opn?.keaLeases ?? []), ...(opn?.arp ?? [])].map((x) => x.ip));
  const macs = new Map<string, number>();
  // Which container answers on an address; one that was really assigned wins over the planned one.
  const guestAt = new Map<string, number>();
  for (const g of guests) {
    const id = identityOf(g.vmid, lanes);
    if (id) guestAt.set(id.ip, g.vmid);
    if (g.config?.mac) macs.set(g.config.mac, g.vmid);
  }
  for (const r of opn?.keaReservations ?? []) {
    const vmid = macs.get(r.mac);
    if (vmid !== undefined) guestAt.set(r.ip, vmid);
  }
  for (const g of guests) if (g.config?.ip) guestAt.set(g.config.ip, g.vmid);
  for (const ip of guestAt.keys()) known.add(ip);
  // Only addresses the plan hands out: anything else in the subnet can be a static device nobody lists.
  const planned = (ip: string) =>
    lanes.some((l) => ip.startsWith(`10.100.${l.vlan}.`)) &&
    Number(ip.split(".")[3]) >= MIN_N &&
    Number(ip.split(".")[3]) <= MAX_N;

  for (const s of opn?.caddy.sites ?? []) {
    const target = s.upstreams.map((u) => `${u.host}${u.port ? `:${u.port}` : ""}`).join(", ");
    // Without the guest list nothing can be said about what is behind an address.
    const dead = snap.proxmox ? s.upstreams.filter((u) => planned(u.host) && !known.has(u.host)) : [];
    if (dead.length > 0)
      out.push({
        key: `dead-route:${s.fqdn}:${target}`,
        kind: "dead-route",
        subject: s.fqdn,
        vmid: null,
        severity: "warn",
        title: `${s.fqdn} points at nothing`,
        detail: `No container or device uses ${dead.map((u) => u.host).join(", ")}. The next container that gets the address is published under this name${s.gate ? "" : ", open to everyone"}. ${dead.length === s.upstreams.length ? "Remove it under Containers, Address trouble." : "Remove that address in Caddy."}`,
      });
    else if (s.gate === null)
      out.push({
        key: `open:${s.fqdn}:${target}`,
        kind: "open",
        subject: s.fqdn,
        vmid: s.upstreams.map((u) => guestAt.get(u.host)).find((v) => v !== undefined) ?? null,
        severity: "warn",
        title: `${s.fqdn} has no access list`,
        detail: `Anyone who can reach Caddy gets to ${target}; only the app's own login protects it. Add an access list in Caddy, or mark it as intended.`,
      });
  }

  for (const g of guests) {
    if (g.type !== "lxc" || !g.config) continue;
    const c = g.config;
    const about = { subject: g.name, vmid: g.vmid };
    const who = `${g.name} (CTID ${g.vmid} on ${g.node})`;
    if (!c.unprivileged)
      out.push({
        key: `privileged:${g.vmid}:${g.name}`,
        kind: "privileged",
        ...about,
        severity: "warn",
        title: `${g.name} is a privileged container`,
        detail: `${who}: root inside is root on the node, so a break-in reaches every guest there. Recreate it as unprivileged if the app allows it.`,
      });
    const id = identityOf(g.vmid, lanes);
    if (id) {
      const off = [
        c.mac !== id.mac ? `MAC is ${c.mac ?? "unset"}, expected ${id.mac}` : null,
        c.vlan !== id.lane.vlan ? `VLAN is ${c.vlan ?? "untagged"}, expected ${id.lane.vlan}` : null,
      ].filter((x) => x !== null);
      if (off.length > 0)
        out.push({
          key: `identity:${g.vmid}:${g.name}:${c.vlan ?? "untagged"}:${c.mac ?? "unset"}`,
          kind: "identity",
          ...about,
          severity: c.vlan === id.lane.vlan ? "info" : "warn",
          title: `${g.name} does not follow the address plan`,
          detail: `CTID ${g.vmid}: ${off.join("; ")}. Firewall rules written for the plan may not apply to it.`,
        });
    }
    if (g.status === "running" && !c.onboot)
      out.push({
        key: `autostart:${g.vmid}:${g.name}`,
        kind: "autostart",
        ...about,
        severity: "info",
        title: `${g.name} does not start at boot`,
        detail: `${who} runs now but stays off after the node restarts.`,
      });
  }

  for (const s of opn?.services ?? [])
    if (!s.running && SECURITY_SERVICES.test(s.name))
      out.push({
        key: `service:${s.name}`,
        kind: "service",
        subject: s.name,
        vmid: null,
        severity: "warn",
        title: `${s.description ?? s.name} is stopped on the firewall`,
        detail: "It is installed but not running, so it protects nothing. Start it in OPNsense, or remove the plugin.",
      });
  return out;
}

export function findingsView(db: Db, snap: Snapshots, hosts: Hosts, lanes: readonly Lane[]): Finding[] {
  const ack = new Set(
    db
      .select()
      .from(acknowledgedFindings)
      .all()
      .map((r) => r.key),
  );
  return [...computeFindings(snap, lanes), ...hostFindings(hosts)].map((f) => ({ ...f, acknowledged: ack.has(f.key) }));
}

// ---------- Wake-on-LAN ----------

const toInt = (ip: string) => ip.split(".").reduce((a, o) => a * 256 + Number(o), 0);
const toIp = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join(".");

/** The online host on the device's network that sends the packet (always-on Proxmox nodes and servers first). */
export function relayFor(ip: string, hosts: Hosts): { hostId: string; name: string; broadcast: string } | null {
  const rank = (h: Hosts[number]) =>
    h.summary.roles.includes("pve") ? 0 : h.summary.roles.includes("workstation") ? 2 : 1;
  for (const h of hosts.filter((x) => x.summary.online).toSorted((a, b) => rank(a) - rank(b))) {
    for (const cidr of (h.sections.system?.ok ? h.sections.system.addresses : null) ?? []) {
      const [addr = "", bits = "32"] = cidr.split("/");
      const size = 2 ** (32 - Number(bits));
      const base = Math.floor(toInt(addr) / size) * size;
      if (size >= 4 && toInt(ip) > base && toInt(ip) < base + size - 1)
        return { hostId: h.summary.id, name: h.summary.name, broadcast: toIp(base + size - 1) };
    }
  }
  return null;
}

// Set on addresses phones and laptops make up per network, and on container MACs: nothing to wake there.
const isRandomMac = (mac: string) => (Number.parseInt(mac.slice(0, 2), 16) & 2) !== 0;
const PROXMOX_OUI = "bc:24:11:";

export function wakeSuggestions(
  snap: Snapshots,
  hosts: Hosts,
  lanes: readonly Lane[],
  saved: ReadonlySet<string>,
): HomelabView["suggestions"] {
  const guests = snap.proxmox?.guests ?? [];
  const guestMacs = new Set(
    guests.flatMap((g) => [identityOf(g.vmid, lanes)?.mac, g.config?.mac]).filter((m) => m !== undefined),
  );
  const guestNames = new Set(guests.map((g) => g.name.toLowerCase()));
  const own = new Set(
    hosts
      .filter((h) => h.summary.roles.includes("pve"))
      .flatMap((h) => (h.sections.system?.ok ? (h.sections.system.addresses ?? []) : []))
      .map((a) => a.split("/")[0]),
  );
  const seen = new Map<string, { name: string | null; ip: string; vendor: string | null }>();
  const opn = snap.opnsense;
  for (const d of [
    ...(opn?.keaReservations ?? []).map((r) => ({ ...r, name: r.hostname ?? r.description, vendor: null })),
    ...(opn?.keaLeases ?? []).map((l) => ({ ...l, name: l.hostname, vendor: null })),
    ...(opn?.arp ?? []).map((a) => ({ ...a, name: null })),
  ]) {
    const prev = seen.get(d.mac);
    seen.set(d.mac, { name: prev?.name ?? d.name, ip: prev?.ip ?? d.ip, vendor: prev?.vendor ?? d.vendor });
  }
  return [...seen]
    .filter(
      ([mac, d]) =>
        /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) &&
        !saved.has(mac) &&
        !isRandomMac(mac) &&
        !mac.startsWith(PROXMOX_OUI) &&
        !mac.startsWith(PLAN_OUI) && // also the reservations that removed containers leave behind
        !guestMacs.has(mac) &&
        !guestNames.has(d.name?.toLowerCase() ?? "") &&
        !own.has(d.ip) &&
        relayFor(d.ip, hosts) !== null,
    )
    .map(([mac, d]) => ({ mac, ip: d.ip, name: d.name ?? d.vendor ?? d.ip, vendor: d.vendor }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

// ---------- everything ----------

export function homelabHealth(db: Db, snap: Snapshots, hosts: Hosts, lanes: readonly Lane[]) {
  return {
    updates: updatesView(db, snap, hosts),
    findings: findingsView(db, snap, hosts, lanes),
    securityUnchecked: uncheckedHosts(hosts),
  };
}

export function buildHomelab(db: Db, snap: Snapshots, hosts: Hosts, env: Env): HomelabView {
  const { lanes } = env.site;
  const devices = db.select().from(wakeDevices).orderBy(wakeDevices.name).all();
  return {
    ...homelabHealth(db, snap, hosts, lanes),
    lanes: lanesView(db, snap, lanes),
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name,
      mac: d.mac,
      ip: d.ip,
      relay: relayFor(d.ip, hosts)?.name ?? null,
    })),
    suggestions: wakeSuggestions(snap, hosts, lanes, new Set(devices.map((d) => d.mac))),
    alignment: buildAlignment(db, snap, env),
  };
}
