import { getPrinterAttributes } from "../../ipp.ts";
import type { FetchLike } from "../../http.ts";
import { defineIntegration } from "../define.ts";
import type { Configured } from "../types.ts";
import { buildPrinterInfo, parseConsumables, parseStatus, parseUsage } from "./parse.ts";

type PrinterClient = { host: string; base: string; fetch: FetchLike };

const REQUESTED = [
  "printer-make-and-model",
  "printer-firmware-string-version",
  "printer-state",
  "printer-state-reasons",
  "printer-alert-description",
  "marker-names",
  "marker-colors",
  "marker-levels",
  "marker-low-levels",
  "marker-high-levels",
  "printer-input-tray",
  "media-col-ready",
  "media-ready",
  "pages-per-minute",
  "pages-per-minute-color",
  "printer-up-time",
  "printer-more-info",
  "printer-supply-info-uri",
];

const MAX_LEDM_BYTES = 1024 * 1024;

// HP LEDM pages are optional: any error (404, timeout, other vendor) just leaves that part out.
// Raw fetch rather than createHttpClient: LEDM answers XML, and the HTTP client parses every body as JSON.
async function ledm<T>(c: PrinterClient, page: string, parse: (xml: string) => T): Promise<T | null> {
  try {
    const res = await c.fetch(`${c.base}/DevMgmt/${page}`, {
      method: "GET",
      headers: {},
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok || Number(res.headers?.get("content-length") ?? 0) > MAX_LEDM_BYTES) return null;
    // shortcut: a body without content-length is read before the cap (bounded by the timeout); count bytes, not chars.
    const text = await res.text();
    return Buffer.byteLength(text) > MAX_LEDM_BYTES ? null : parse(text);
  } catch {
    return null;
  }
}

// The printer is usually switched off: a failed poll throws, and the store keeps the last good snapshot.
export const printer = defineIntegration({
  id: "printer",
  name: "Printer",
  pollIntervalSec: 120,
  configure({ env, fetch }): Configured<PrinterClient> {
    if (!env.printer) return { ok: false, reason: "PRINTER_URL not set" };
    const url = new URL(env.printer.url);
    return { ok: true, client: { host: url.hostname, base: env.printer.url.replace(/\/$/, ""), fetch } };
  },
  async poll(c, ctx) {
    const attrs = await getPrinterAttributes(c.fetch, c.host, REQUESTED);
    const [usage, consumables, status] = await Promise.all([
      ledm(c, "ProductUsageDyn.xml", parseUsage),
      ledm(c, "ConsumableConfigDyn.xml", parseConsumables),
      ledm(c, "ProductStatusDyn.xml", parseStatus),
    ]);
    return buildPrinterInfo(attrs, { usage, consumables, status }, ctx.now());
  },
  metrics(d, ctx) {
    const ts = ctx.now().getTime();
    return [
      ...d.markers.flatMap((m) =>
        m.level === null ? [] : [{ series: "printer.ink", scope: m.name, ts, value: m.level }],
      ),
      ...(d.counters ? [{ series: "printer.pages", scope: "printer", ts, value: d.counters.total }] : []),
    ];
  },
});
