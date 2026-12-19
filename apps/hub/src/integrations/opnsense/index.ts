import { z } from "zod";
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
      device: z.string().optional(),
      "received-bytes": z.number().optional(),
      "sent-bytes": z.number().optional(),
    }),
  ),
});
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

export const OPNSENSE = {
  keaReservations: "/kea/dhcpv4/search_reservation",
  keaSubnets: "/kea/dhcpv4/search_subnet",
  unboundOverrides: "/unbound/settings/search_host_override",
  caddyDomains: "/caddy/reverse_proxy/search_reverse_proxy",
  caddySubdomains: "/caddy/reverse_proxy/search_subdomain",
  caddyHandles: "/caddy/reverse_proxy/search_handle",
  caddyAccessLists: "/caddy/reverse_proxy/search_access_list",
} as const;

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
    const [fw, info, gws, ifs, leases, resv, overrides, services, domains, subs, handles, acls] = await Promise.all([
      // Optional: the Firmware privilege also allows upgrades, so a least-privilege hub user may lack it.
      optional(client.get("/core/firmware/status", FirmwareStatus), { status: "unavailable" }),
      client.get("/diagnostics/system/system_information", SystemInfo),
      client.get("/routes/gateway/status", Gateways),
      client.get("/diagnostics/interface/get_interface_statistics", InterfaceStats),
      client.get("/kea/leases4/search", Leases),
      client.get(OPNSENSE.keaReservations, Rows),
      client.get(OPNSENSE.unboundOverrides, Rows),
      optional(client.get("/core/service/search", Services), { rows: [] }),
      optional(client.get(OPNSENSE.caddyDomains, Rows), { rows: [] }),
      optional(client.get(OPNSENSE.caddySubdomains, Rows), { rows: [] }),
      optional(client.get(OPNSENSE.caddyHandles, Rows), { rows: [] }),
      optional(client.get(OPNSENSE.caddyAccessLists, Rows), { rows: [] }),
    ]);
    const updates = (fw.new_packages?.length ?? 0) + (fw.upgrade_packages?.length ?? 0);
    const caddy = (rows: RowT[], name: string[], detail: string[]) =>
      rows.map((r) => ({ uuid: r.uuid, name: field(r, ...name) ?? r.uuid, detail: field(r, ...detail) ?? "" }));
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
      interfaces: Object.values(ifs.statistics).flatMap((s) =>
        s.name && s["received-bytes"] !== undefined
          ? [{ name: s.name, device: s.device ?? s.name, rxBytes: s["received-bytes"], txBytes: s["sent-bytes"] ?? 0 }]
          : [],
      ),
      keaLeases: leases.rows.map((l) => ({
        ip: field(l, "address") ?? "",
        mac: (field(l, "hwaddr", "hw_address") ?? "").toLowerCase(),
        hostname: field(l, "hostname"),
        state: field(l, "state"),
      })),
      keaReservations: resv.rows.map(toReservation).map(({ subnet: _s, ...r }) => r),
      unboundOverrides: overrides.rows.map(toOverride),
      caddy: {
        domains: caddy(domains.rows, ["FromDomain"], ["FromPort", "description"]),
        subdomains: caddy(subs.rows, ["FromDomain"], ["reverse", "accesslist"]),
        handles: caddy(handles.rows, ["ToDomain"], ["ToPort", "HandleType"]),
        accessLists: caddy(acls.rows, ["accesslistName", "accesslist", "name"], ["clientIps"]),
      },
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
          out.push({ series: "iface.rx", scope: i.name, ts, value: (i.rxBytes - p.rxBytes) / secs });
          out.push({ series: "iface.tx", scope: i.name, ts, value: (i.txBytes - p.txBytes) / secs });
        }
      }
    }
    return out;
  },
});
