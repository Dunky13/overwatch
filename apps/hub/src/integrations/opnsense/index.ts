import { z } from "zod";
import type { CaddyRoute, OpnsenseSnapshot } from "@overwatch/protocol";
import { createHttpClient, type HttpClient } from "../../http.ts";
import { defineIntegration } from "../define.ts";

const Row = z.looseObject({ uuid: z.string() });
export const Rows = z.object({ rows: z.array(Row) });
type RowT = z.infer<typeof Row>;

// Reads the first present string/number field among `keys` from a loose row.
export function field(row: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = row[k];
    if (typeof v === "string" && v !== "") return v;
    if (typeof v === "number") return String(v);
  }
  return null;
}
const num = (s: string | null): number | null => {
  if (s === null) return null;
  const m = /-?\d+(\.\d+)?/.exec(s);
  return m ? Number(m[0]) : null;
};

const Truthy = z.union([z.string(), z.number(), z.boolean()]);
const FirmwareStatus = z.looseObject({
  status: z.string().optional(),
  status_msg: z.string().optional(),
  needs_reboot: Truthy.optional(),
  new_packages: z.array(z.looseObject({})).optional(),
  upgrade_packages: z.array(z.looseObject({})).optional(),
});
const SystemInfo = z.looseObject({ name: z.string().optional(), versions: z.array(z.string()).optional() });
const Gateways = z.object({
  items: z.array(
    z.looseObject({
      name: z.string(),
      address: z.string().optional(),
      status: z.string().optional(),
      status_translated: z.string().optional(),
      loss: z.string().optional(),
      delay: z.string().optional(),
    }),
  ),
});
const InterfaceStats = z.object({
  statistics: z.record(
    z.string(),
    z.looseObject({
      name: z.string().optional(),
      network: z.string().optional(),
      address: z.string().optional(),
      "received-bytes": z.number().optional(),
      "sent-bytes": z.number().optional(),
    }),
  ),
});
/**
 * The firewall lists every device once with its totals (network `<Link#n>`) and once more per address, under keys such as
 * `[LAN] (vtnet1) / 10.100.40.1`.
 */
export function interfacesOf({ statistics }: z.infer<typeof InterfaceStats>) {
  const rows = Object.entries(statistics);
  return rows.flatMap(([key, s]) => {
    if (!s.name || !s.network?.startsWith("<Link")) return [];
    const addresses = rows.flatMap(([, a]) => {
      const bits = a.network?.split("/")[1];
      // Link-local addresses exist on every interface and say nothing about it.
      return a.name === s.name && a.address && bits && !a.address.startsWith("fe80:") ? [`${a.address}/${bits}`] : [];
    });
    return [
      {
        name: /^\[(.+?)\]/.exec(key)?.[1] ?? s.name,
        device: s.name,
        addresses,
        rxBytes: s["received-bytes"] ?? 0,
        txBytes: s["sent-bytes"] ?? 0,
      },
    ];
  });
}
const Leases = z.object({ rows: z.array(z.looseObject({ address: z.string().optional() })) });
const Services = z.object({
  rows: z.array(z.looseObject({ name: z.string(), description: z.string().optional(), running: Truthy.optional() })),
});
export const OpnWrite = z.looseObject({
  result: z.string().optional(),
  status: z.string().optional(),
  uuid: z.string().optional(),
  validations: z.record(z.string(), z.json()).optional(),
});

const truthy = (v: z.infer<typeof Truthy> | undefined) => v === true || v === 1 || v === "1" || v === "true";

export type KeaReservation = {
  uuid: string;
  subnet: string | null;
  ip: string;
  mac: string;
  hostname: string | null;
  description: string | null;
};
export const toReservation = (r: RowT): KeaReservation => ({
  uuid: r.uuid,
  subnet: field(r, "subnet"),
  ip: field(r, "ip_address") ?? "",
  mac: (field(r, "hw_address") ?? "").toLowerCase(),
  hostname: field(r, "hostname"),
  description: field(r, "description"),
});
export const toOverride = (r: RowT) => ({
  uuid: r.uuid,
  hostname: field(r, "hostname") ?? "",
  domain: field(r, "domain") ?? "",
  ip: field(r, "server") ?? "",
  description: field(r, "description"),
});

type Site = NonNullable<z.infer<typeof OpnsenseSnapshot>["caddy"]["sites"]>[number];
const on = (r: RowT) => field(r, "enabled") !== "0"; // absent = enabled

/**
 * What each enabled Caddy site serves and what keeps strangers out, following os-caddy's Caddyfile template: every
 * domain and subdomain is its own site block, so a subdomain does not inherit the access list of its parent.
 */
export function caddySites(input: {
  domains: RowT[];
  subdomains: RowT[];
  handles: RowT[];
  accessLists: RowT[];
}): Site[] {
  const gateOf = (r: RowT): string | null => {
    const id = field(r, "accesslist");
    const acl = id ? input.accessLists.find((a) => a.uuid === id) : undefined;
    // An inverted list blocks the listed addresses and lets everyone else in, so it does not gate the site.
    if (id && !(acl && field(acl, "accesslistInvert") === "1"))
      return (acl && field(acl, "accesslistName")) ?? field(r, "%accesslist") ?? "access list";
    const login =
      field(r, "basicauth") !== null ||
      field(r, "ForwardAuth") === "1" ||
      (field(r, "ClientAuthMode") ?? "").startsWith("require");
    return login ? "login" : null;
  };
  const live = new Set(input.domains.filter(on).map((d) => d.uuid));
  const site = (r: RowT, handles: RowT[]): Site => {
    const gates = handles.map(gateOf);
    return {
      fqdn: field(r, "FromDomain") ?? r.uuid,
      upstreams: handles.flatMap((h) =>
        (field(h, "ToDomain") ?? "")
          .split(",")
          .filter(Boolean)
          .map((host) => ({ host, port: field(h, "ToPort") })),
      ),
      // One open path is enough to make the site open.
      gate: gateOf(r) ?? (gates.length > 0 && !gates.includes(null) ? (gates[0] ?? null) : null),
    };
  };
  const handles = input.handles.filter(on);
  return [
    ...input.subdomains
      .filter((s) => on(s) && live.has(field(s, "reverse") ?? ""))
      .map((s) =>
        site(
          s,
          handles.filter((h) => field(h, "subdomain") === s.uuid),
        ),
      ),
    ...input.domains.filter(on).map((d) =>
      site(
        d,
        handles.filter((h) => field(h, "reverse") === d.uuid && field(h, "subdomain") === null),
      ),
    ),
  ].filter((s) => s.upstreams.length > 0);
}

/** Every handler with its hostname, and the subdomains that have none. */
export function caddyRoutes(input: { domains: RowT[]; subdomains: RowT[]; handles: RowT[] }) {
  const domains = new Map(input.domains.map((d) => [d.uuid, d]));
  const subs = new Map(input.subdomains.map((s) => [s.uuid, s]));
  const routes = input.handles.map((h): CaddyRoute => {
    const sub = field(h, "subdomain");
    const site = sub ? subs.get(sub) : domains.get(field(h, "reverse") ?? "");
    const parent = sub ? domains.get((site && field(site, "reverse")) ?? "") : site;
    const siteOn = site !== undefined && on(site) && parent !== undefined && on(parent);
    return {
      uuid: h.uuid,
      subdomain: sub,
      fqdn: (site && field(site, "FromDomain")) ?? h.uuid,
      hosts: (field(h, "ToDomain") ?? "").split(",").flatMap((x) => (x.trim() ? [x.trim()] : [])),
      port: field(h, "ToPort"),
      on: on(h),
      siteOn,
      live: on(h) && siteOn,
    };
  });
  const used = new Set(routes.map((r) => r.subdomain));
  const unrouted = input.subdomains
    .filter((s) => !used.has(s.uuid))
    .map((s) => ({ uuid: s.uuid, fqdn: field(s, "FromDomain") ?? s.uuid }));
  return { routes, unrouted };
}

const Arp = z.array(z.looseObject({ ip: z.string(), mac: z.string(), manufacturer: z.string().optional() }));

const toArp = (a: z.infer<typeof Arp>[number]) => ({
  ip: a.ip,
  mac: a.mac.toLowerCase(),
  vendor: a.manufacturer || null,
});
const toLease = (l: z.infer<typeof Leases>["rows"][number]) => ({
  ip: field(l, "address") ?? "",
  mac: (field(l, "hwaddr", "hw_address") ?? "").toLowerCase(),
  hostname: field(l, "hostname"),
  state: field(l, "state"),
});

export const OPNSENSE = {
  keaReservations: "/kea/dhcpv4/search_reservation",
  keaSubnets: "/kea/dhcpv4/search_subnet",
  unboundOverrides: "/unbound/settings/search_host_override",
  caddyDomains: "/caddy/reverse_proxy/search_reverse_proxy",
  caddySubdomains: "/caddy/reverse_proxy/search_subdomain",
  caddyHandles: "/caddy/reverse_proxy/search_handle",
  caddyAccessLists: "/caddy/reverse_proxy/search_access_list",
} as const;

/** The records that name or reach a container, read now. Unlike the poll it fails when Caddy cannot be read. */
export async function readRecords(client: HttpClient) {
  const [reservations, leases, domains, subdomains, handles, arp] = await Promise.all([
    client.get(OPNSENSE.keaReservations, Rows),
    client.get("/kea/leases4/search", Leases),
    client.get(OPNSENSE.caddyDomains, Rows),
    client.get(OPNSENSE.caddySubdomains, Rows),
    client.get(OPNSENSE.caddyHandles, Rows),
    client.get("/diagnostics/interface/get_arp", Arp).catch(() => null),
  ]);
  return {
    keaReservations: reservations.rows.map(toReservation),
    keaLeases: leases.rows.map(toLease),
    arp: arp?.map(toArp),
    caddy: caddyRoutes({ domains: domains.rows, subdomains: subdomains.rows, handles: handles.rows }),
  };
}

export const opnsense = defineIntegration({
  id: "opnsense",
  name: "OPNsense",
  pollIntervalSec: 60,
  configure({ env, fetch }) {
    const c = env.opnsense;
    if (!c) {
      const missing = env.partial.opnsense;
      return {
        ok: false,
        reason: missing ? `missing ${missing.join(", ")}` : "OPNSENSE_URL, OPNSENSE_KEY, OPNSENSE_SECRET not set",
      };
    }
    const auth = `Basic ${Buffer.from(`${c.key}:${c.secret}`).toString("base64")}`;
    return {
      ok: true,
      client: createHttpClient({
        baseUrl: `${c.url.replace(/\/$/, "")}/api`,
        headers: () => ({ authorization: auth }),
        caFile: c.caFile,
        fetch,
      }),
    };
  },
  http: (client: HttpClient) => client,
  async poll(client) {
    const optional = <T>(p: Promise<T>, fallback: T) => p.catch(() => fallback);
    const orNull = <T>(p: Promise<T>) => p.catch(() => null);
    const [fw, info, gws, ifs, leases, resv, overrides, services, domains, subs, handles, acls, arp] =
      await Promise.all([
        // Optional: the Firmware privilege also allows upgrades, so a least-privilege hub user may lack it.
        optional(client.get("/core/firmware/status", FirmwareStatus), { status: "unavailable" }),
        client.get("/diagnostics/system/system_information", SystemInfo),
        client.get("/routes/gateway/status", Gateways),
        client.get("/diagnostics/interface/get_interface_statistics", InterfaceStats),
        client.get("/kea/leases4/search", Leases),
        client.get(OPNSENSE.keaReservations, Rows),
        client.get(OPNSENSE.unboundOverrides, Rows),
        optional(client.get("/core/service/search", Services), { rows: [] }),
        orNull(client.get(OPNSENSE.caddyDomains, Rows)),
        orNull(client.get(OPNSENSE.caddySubdomains, Rows)),
        orNull(client.get(OPNSENSE.caddyHandles, Rows)),
        orNull(client.get(OPNSENSE.caddyAccessLists, Rows)),
        orNull(client.get("/diagnostics/interface/get_arp", Arp)),
      ]);
    const updates = (fw.new_packages?.length ?? 0) + (fw.upgrade_packages?.length ?? 0);
    const caddy = (r: { rows: RowT[] } | null, name: string[], detail: string[]) =>
      (r?.rows ?? []).map((r) => ({
        uuid: r.uuid,
        name: field(r, ...name) ?? r.uuid,
        detail: field(r, ...detail) ?? "",
      }));
    return {
      system: { name: info.name ?? null, version: info.versions?.[0] ?? null },
      firmware: {
        status: fw.status ?? "unknown",
        message: fw.status_msg ?? null,
        updatesAvailable: updates > 0 || fw.status === "update" || fw.status === "upgrade",
        needsReboot: truthy(fw.needs_reboot),
      },
      gateways: gws.items.map((g) => ({
        name: g.name,
        address: g.address && g.address !== "~" ? g.address : null,
        status: g.status_translated ?? g.status ?? "unknown",
        delayMs: num(g.delay ?? null),
        lossPercent: num(g.loss ?? null),
      })),
      interfaces: interfacesOf(ifs),
      keaLeases: leases.rows.map(toLease),
      keaReservations: resv.rows.map(toReservation).map(({ subnet: _s, ...r }) => r),
      unboundOverrides: overrides.rows.map(toOverride),
      caddy: {
        domains: caddy(domains, ["FromDomain"], ["FromPort", "description"]),
        subdomains: caddy(subs, ["FromDomain"], ["reverse", "accesslist"]),
        handles: caddy(handles, ["ToDomain"], ["ToPort", "HandleType"]),
        accessLists: caddy(acls, ["accesslistName", "accesslist", "name"], ["clientIps"]),
        // All four or nothing: a part that failed would read as "no sites" or "no access list".
        sites:
          domains && subs && handles && acls
            ? caddySites({
                domains: domains.rows,
                subdomains: subs.rows,
                handles: handles.rows,
                accessLists: acls.rows,
              })
            : undefined,
        ...(domains && subs && handles
          ? caddyRoutes({ domains: domains.rows, subdomains: subs.rows, handles: handles.rows })
          : {}),
      },
      arp: arp?.map(toArp),
      services: services.rows.map((s) => ({
        name: s.name,
        description: s.description ?? null,
        running: truthy(s.running),
      })),
    };
  },
  metrics(d, ctx) {
    const ts = ctx.now().getTime();
    const prev = ctx.previous?.id === "opnsense" ? ctx.previous.data : null;
    const secs = ctx.previousAt ? (ts - ctx.previousAt.getTime()) / 1000 : 0;
    const out = [
      { series: "dhcp.leases", scope: "kea", ts, value: d.keaLeases.length },
      ...d.gateways.flatMap((g) => [
        ...(g.delayMs !== null ? [{ series: "gateway.delay", scope: g.name, ts, value: g.delayMs }] : []),
        ...(g.lossPercent !== null ? [{ series: "gateway.loss", scope: g.name, ts, value: g.lossPercent }] : []),
      ]),
    ];
    if (prev && secs > 0) {
      for (const i of d.interfaces) {
        const p = prev.interfaces.find((x) => x.device === i.device);
        if (p && i.rxBytes >= p.rxBytes && i.txBytes >= p.txBytes) {
          out.push({ series: "iface.rx", scope: i.device, ts, value: (i.rxBytes - p.rxBytes) / secs });
          out.push({ series: "iface.tx", scope: i.device, ts, value: (i.txBytes - p.txBytes) / secs });
        }
      }
    }
    return out;
  },
});
