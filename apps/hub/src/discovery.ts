import type { HostInfo, IntegrationSnapshot, UnmonitoredItem } from "@overwatch/protocol";
import type { z } from "zod";
import type { Snapshots } from "./attention.ts";
import { identityOf } from "./lanes.ts";
import type { Lane } from "./env.ts";

type Item = z.infer<typeof UnmonitoredItem>;
type Role = z.infer<typeof HostInfo>["roles"][number];

export type Enrolled = { name: string; hostname: string | null; ips: string[] };

const norm = (s: string) => s.trim().toLowerCase().split(".")[0] ?? "";

export function installCommand(publicUrl: string, roles: Role[]): string {
  return `curl -fsSL ${publicUrl}/install.sh | sh${roles.length > 0 ? ` -s -- --roles ${roles.join(",")}` : ""}`;
}

type Candidate = {
  name: string;
  sources: Set<Item["sources"][number]>;
  ips: Set<string>;
  macs: Set<string>;
  os: string | null;
  roles: Set<Role>;
};

// Cross-references what the integrations know about with enrolled hosts: hostname first, then IP, then MAC.
export function computeUnmonitored(input: {
  enrolled: Enrolled[];
  snapshots: Snapshots;
  dismissed: ReadonlySet<string>;
  publicUrl: string;
  lanes: readonly Lane[];
}): Item[] {
  const { snapshots: snap } = input;
  const cands = new Map<string, Candidate>();
  const add = (
    name: string | null,
    src: Item["sources"][number],
    o: { ip?: string; mac?: string; os?: string; role?: Role },
  ) => {
    const key = name ? `h:${norm(name)}` : o.mac ? `mac:${o.mac}` : o.ip ? `ip:${o.ip}` : null;
    if (!key || key === "h:") return;
    const c = cands.get(key) ?? {
      name: name ? norm(name) : (o.ip ?? o.mac ?? key),
      sources: new Set(),
      ips: new Set(),
      macs: new Set(),
      os: null,
      roles: new Set(),
    };
    c.sources.add(src);
    if (o.ip) c.ips.add(o.ip);
    if (o.mac) c.macs.add(o.mac.toLowerCase());
    c.os ??= o.os ?? null;
    if (o.role) c.roles.add(o.role);
    cands.set(key, c);
  };

  // Linux/macOS machines known to Tailscale but offline: not listed themselves, but their leases are machines.
  const offlineMachines = new Set<string>();
  for (const d of snap.tailscale?.devices ?? []) {
    const os = d.os.toLowerCase();
    if (!d.online && (os === "linux" || os === "macos")) offlineMachines.add(`h:${norm(d.hostname || d.name)}`);
    if (!d.online || (os !== "linux" && os !== "macos")) continue; // phones, windows and offline nodes cannot run (or are not running) a daemon
    for (const ip of d.addresses.length > 0 ? d.addresses : [""])
      add(d.hostname || d.name, "tailscale", { ...(ip ? { ip } : {}), os });
  }
  for (const l of snap.opnsense?.keaLeases ?? []) {
    if (l.hostname) add(l.hostname, "kea", { ip: l.ip, mac: l.mac });
  }
  for (const r of snap.opnsense?.keaReservations ?? []) {
    if (r.hostname) add(r.hostname, "kea", { ip: r.ip, mac: r.mac });
  }
  for (const n of snap.proxmox?.nodes ?? []) add(n.node, "proxmox", { role: "pve", os: "linux" });
  // Proxmox guests are monitored through the Proxmox integration, so they (and their DHCP leases, matched by
  // name or by the site's CTID LNN <-> 02:ab:cd:00:0L:NN MAC convention) are not daemon candidates.
  const guestNames = new Set<string>();
  const guestMacs = new Set<string>();
  for (const g of snap.proxmox?.guests ?? []) {
    guestNames.add(`h:${norm(g.name)}`);
    const id = identityOf(g.vmid, input.lanes);
    if (id) guestMacs.add(id.mac);
  }

  // Identity of everything we already monitor, grown by what the sources say about those names.
  const names = new Set(input.enrolled.flatMap((h) => [norm(h.name), ...(h.hostname ? [norm(h.hostname)] : [])]));
  const ips = new Set(input.enrolled.flatMap((h) => h.ips));
  const macs = new Set<string>();
  for (const [key, c] of cands) {
    if (names.has(key.slice(2)) && key.startsWith("h:")) {
      c.ips.forEach((i) => ips.add(i));
      c.macs.forEach((m) => macs.add(m));
    }
  }

  const out: Item[] = [];
  for (const [key, c] of cands) {
    const monitored =
      (key.startsWith("h:") && names.has(key.slice(2))) ||
      [...c.ips].some((i) => ips.has(i)) ||
      [...c.macs].some((m) => macs.has(m));
    const guest = guestNames.has(key) || [...c.macs].some((m) => guestMacs.has(m));
    if (monitored || guest || input.dismissed.has(key)) continue;
    const roles = new Set(c.roles);
    if ([...c.ips].some((i) => i.startsWith("10.100.50.")) || /(^|[^a-z])(pi|raspberry|rpi)([^a-z]|$)/.test(c.name))
      roles.add("pi");
    // A DHCP lease alone says nothing about the OS: without Tailscale, Proxmox or the Pi subnet it is a device.
    const device = roles.size === 0 && c.sources.size === 1 && c.sources.has("kea") && !offlineMachines.has(key);
    if (!device && roles.size === 0) roles.add(c.os === "macos" ? "workstation" : "server");
    const suggestedRoles = [...roles];
    out.push({
      key,
      name: c.name,
      sources: [...c.sources],
      addresses: [...c.ips].filter(Boolean),
      macs: [...c.macs],
      os: c.os,
      kind: device ? "device" : "candidate",
      suggestedRoles,
      installCommand: device ? null : installCommand(input.publicUrl, suggestedRoles),
    });
  }
  return out.toSorted((a, b) => a.name.localeCompare(b.name));
}

export type { IntegrationSnapshot };
