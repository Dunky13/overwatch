import { z } from "zod";
import { PrinterInfo as PrinterInfoSchema, PrinterStateReason } from "@overwatch/protocol";
import type { IppValue } from "../../ipp.ts";

// ---------- HP LEDM (XML) ----------
// Small targeted extractors: the pages repeat tag names in different sections, so every lookup is scoped to its
// parent element and nested usage tables are cut out first.

const tagRe = (name: string, body: string) =>
  new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>${body}</(?:\\w+:)?${name}>`, "g");
const blocks = (xml: string, name: string): string[] =>
  [...xml.matchAll(tagRe(name, "([\\s\\S]*?)"))].map((m) => m[1] ?? "");
const block = (xml: string, name: string): string | null => blocks(xml, name)[0] ?? null;
const values = (xml: string, name: string): string[] =>
  [...xml.matchAll(tagRe(name, "([^<]*)"))].map((m) => (m[1] ?? "").trim());
const value = (xml: string, name: string): string | null => values(xml, name)[0] ?? null;
// Drops per-media / per-job tables nested in a subunit so the first match is the subunit's own counter.
const ownCounters = (xml: string) =>
  xml.replace(/<((?:\w+:)?(?:UsageBy\w+|A4EquivalentImpressions))\b[^>]*>[\s\S]*?<\/\1>/g, "");

const Count = z.coerce.number().int().nonnegative();
const count = (v: string | null): number | null => {
  const r = v === null ? null : Count.safeParse(v);
  return r?.success ? r.data : null;
};

export const LedmUsage = z.object({
  total: Count,
  color: Count,
  mono: Count,
  simplexSheets: Count,
  duplexSheets: Count,
  jams: Count,
  mispicks: Count,
  scans: Count,
  flatbedScans: Count,
  adfScans: Count,
});
export type LedmUsage = z.infer<typeof LedmUsage>;

export function parseUsage(xml: string): LedmUsage | null {
  const printerBlock = block(xml, "PrinterSubunit");
  if (printerBlock === null) return null;
  const p = ownCounters(printerBlock);
  const s = ownCounters(block(xml, "ScannerEngineSubunit") ?? "");
  const r = LedmUsage.safeParse({
    total: value(p, "TotalImpressions") ?? "n/a",
    color: value(p, "ColorImpressions") ?? 0,
    mono: value(p, "MonochromeImpressions") ?? 0,
    simplexSheets: value(p, "SimplexSheets") ?? 0,
    duplexSheets: value(p, "DuplexSheets") ?? 0,
    jams: value(p, "JamEvents") ?? 0,
    mispicks: value(p, "MispickEvents") ?? 0,
    scans: value(s, "ScanImages") ?? 0,
    flatbedScans: value(s, "FlatbedImages") ?? 0,
    adfScans: value(s, "AdfImages") ?? 0,
  });
  return r.success ? r.data : null;
}

export const LedmConsumable = z.object({
  label: z.string().min(1), // "CMY", "K"
  cartridge: z.string().nullable(), // "303XL"
  level: z.number().int().min(0).max(100).nullable(),
  state: z.string().nullable(),
  refilled: z.boolean().nullable(),
});
export type LedmConsumable = z.infer<typeof LedmConsumable>;

export function parseConsumables(xml: string): LedmConsumable[] {
  return blocks(xml, "ConsumableInfo").flatMap((b) => {
    const life = block(b, "ConsumableLifeState") ?? "";
    const refilled = value(life, "IsRefilled");
    const r = LedmConsumable.safeParse({
      label: value(b, "ConsumableLabelCode") ?? "",
      cartridge: value(b, "ConsumableSelectibilityNumber"),
      level: count(value(b, "ConsumablePercentageLevelRemaining")),
      state: value(life, "ConsumableState"),
      refilled: refilled === null ? null : refilled === "true",
    });
    return r.success ? [r.data] : [];
  });
}

export const LedmStatus = z.object({
  categories: z.array(z.string()), // e.g. trayEmpty, inPowerSave
  alerts: z.array(
    z.object({
      id: z.string(),
      severity: z.string().nullable(),
      bin: z.string().nullable(),
      marker: z.string().nullable(),
    }),
  ),
});
export type LedmStatus = z.infer<typeof LedmStatus>;

export function parseStatus(xml: string): LedmStatus {
  const alerts = blocks(xml, "Alert").map((b) => ({
    id: value(b, "ProductStatusAlertID") ?? "",
    severity: value(b, "Severity"),
    bin: value(b, "AlertDetailsInputBin"),
    marker: value(b, "AlertDetailsMarkerColor"),
  }));
  return LedmStatus.parse({
    categories: values(xml, "StatusCategory"),
    alerts: alerts.filter((a) => a.id !== ""),
  });
}

// ---------- IPP attributes -> PrinterInfo ----------

type Attrs = Map<string, IppValue[]>;
const strs = (a: Attrs, k: string): string[] => (a.get(k) ?? []).filter((v): v is string => typeof v === "string");
const nums = (a: Attrs, k: string): number[] => (a.get(k) ?? []).filter((v): v is number => typeof v === "number");
const str = (a: Attrs, k: string): string | null => strs(a, k).find((s) => s !== "") ?? null;
const num = (a: Attrs, k: string): number | null => nums(a, k)[0] ?? null;

const humanize = (s: string) => {
  const t = s
    .replace(/[-_]/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

const REASON_TEXT: Record<string, string> = {
  "media-empty": "A paper tray is empty",
  "media-needed": "Paper needed",
  "media-jam": "Paper jam",
  "media-low": "Paper running low",
  "door-open": "Door open",
  "cover-open": "Cover open",
  "marker-supply-low": "Ink low",
  "marker-supply-empty": "Ink empty",
  "marker-waste-almost-full": "Waste ink almost full",
  "marker-waste-full": "Waste ink full",
  offline: "Offline",
  paused: "Paused",
  "connecting-to-device": "Connecting to the printer",
  "input-tray-missing": "Tray missing",
  "output-area-full": "Output tray full",
  "toner-low": "Toner low",
  "toner-empty": "Toner empty",
  "sleep-mode": "Power save",
};

export function stateReason(raw: string): z.infer<typeof PrinterStateReason> {
  const m = /^(.*?)(?:-(report|warning|error))?$/.exec(raw);
  const keyword = m?.[1] ?? raw;
  return {
    keyword,
    severity: m?.[2] === "error" || m?.[2] === "warning" ? m[2] : "report",
    text: REASON_TEXT[keyword] ?? humanize(keyword),
  };
}

const LEDM_TEXT: Record<string, string> = {
  trayEmpty: "Tray empty",
  usedConsumable: "Used cartridge installed",
  cartridgeCounterfeitQuestion: "Cartridge authenticity unconfirmed (answer on the printer display)",
};
const BINS: Record<string, string> = {
  PhotoTray: "Photo tray",
  MainTray: "Main tray",
  Tray1: "Main tray",
  Tray2: "Photo tray",
};
const SEVERITY: Record<string, "info" | "warning" | "error"> = { info: "info", warning: "warning", error: "error" };

const HEX_LETTER: Record<string, string> = { "#000000": "K", "#00FFFF": "C", "#FF00FF": "M", "#FFFF00": "Y" };

const TRAY_NAMES: Record<string, { name: string; source: string; bin: string }> = {
  InputTray1: { name: "Main tray", source: "main", bin: "Main tray" },
  InputTray2: { name: "Photo tray", source: "photo", bin: "Photo tray" },
};

function kv(s: string): Record<string, string> {
  return Object.fromEntries(
    s
      .split(";")
      .filter(Boolean)
      .map((p) => {
        const i = p.indexOf("=");
        return [p.slice(0, i), p.slice(i + 1)];
      }),
  );
}

const collectionStr = (c: IppValue, key: string): string | null => {
  const v = c instanceof Map ? c.get(key)?.[0] : undefined;
  return typeof v === "string" ? v : null;
};

export type Ledm = { usage: LedmUsage | null; consumables: LedmConsumable[] | null; status: LedmStatus | null };

export function buildPrinterInfo(a: Attrs, ledm: Ledm, now: Date): z.infer<typeof PrinterInfoSchema> {
  const stateCode = num(a, "printer-state");
  const rawReasons = strs(a, "printer-state-reasons")
    .filter((r) => r !== "none")
    .map(stateReason);

  const names = strs(a, "marker-names");
  const colors = strs(a, "marker-colors");
  const levels = nums(a, "marker-levels");
  const lows = nums(a, "marker-low-levels");
  const highs = nums(a, "marker-high-levels");
  const markers = names.map((name, i) => {
    const cols = (colors[i] ?? "")
      .split("#")
      .filter(Boolean)
      .map((c) => `#${c.toUpperCase()}`);
    const label = cols.map((c) => HEX_LETTER[c] ?? "").join("");
    const cons = ledm.consumables?.find((c) => c.label === label);
    const level = levels[i];
    return {
      name,
      colors: cols,
      level: level === undefined || level < 0 ? null : level,
      low: lows[i] ?? null,
      high: highs[i] ?? null,
      cartridge: cons?.cartridge ?? null,
      state: cons?.state ?? null,
      refilled: cons?.refilled ?? null,
    };
  });

  const emptyBins = new Set(
    (ledm.status?.alerts ?? []).filter((x) => x.id === "trayEmpty").map((x) => BINS[x.bin ?? ""]),
  );
  const ready = a.get("media-col-ready") ?? [];
  const trays = strs(a, "printer-input-tray").flatMap((raw) => {
    const t = kv(raw);
    const known = TRAY_NAMES[t.name ?? ""];
    const x = Number(t.mediaxfeed);
    const y = Number(t.mediafeed);
    if (!known && !(x > 0 && y > 0)) return []; // "auto" and other virtual sources
    const name = known?.name ?? humanize(t.name ?? "tray");
    const loaded = known ? ready.find((c) => collectionStr(c, "media-source") === known.source) : undefined;
    return [
      {
        name,
        widthMm: x > 0 ? x / 1000 : null,
        heightMm: y > 0 ? y / 1000 : null,
        mediaType: loaded ? collectionStr(loaded, "media-type") : null,
        status:
          ledm.status === null ? ("unknown" as const) : emptyBins.has(name) ? ("empty" as const) : ("ok" as const),
      },
    ];
  });

  // With per-tray status known, a `media-empty-report` reason only repeats what the trays already show.
  const reasons = rawReasons.filter((r) => !(r.keyword === "media-empty" && r.severity === "report" && ledm.status));
  // IPP alert descriptions duplicate the LEDM alerts, so they are only a fallback when LEDM is unavailable.
  const alerts = [
    ...(ledm.status
      ? []
      : strs(a, "printer-alert-description")
          .filter((t) => t !== "")
          .map((text) => ({ source: "ipp" as const, id: null, text, severity: "warning" as const }))),
    ...(ledm.status?.alerts ?? []).map((x) => ({
      source: "ledm" as const,
      id: x.id,
      text: `${LEDM_TEXT[x.id] ?? humanize(x.id)}${x.bin ? ` (${BINS[x.bin] ?? x.bin})` : ""}`,
      severity: SEVERITY[(x.severity ?? "").toLowerCase()] ?? "warning",
    })),
  ];

  return PrinterInfoSchema.parse({
    model: str(a, "printer-make-and-model"),
    firmware: str(a, "printer-firmware-string-version"),
    state: stateCode === 4 ? "processing" : stateCode === 5 ? "stopped" : "idle",
    stateReasons: reasons,
    powerSave: ledm.status?.categories.includes("inPowerSave") ?? false,
    alerts,
    markers,
    trays,
    mediaReady: strs(a, "media-ready"),
    ppm: { mono: num(a, "pages-per-minute"), color: num(a, "pages-per-minute-color") },
    uptimeSec: num(a, "printer-up-time"),
    counters: ledm.usage,
    ewsUrl: str(a, "printer-more-info"),
    supplyUrl: str(a, "printer-supply-info-uri"),
    lastSeen: now.toISOString(),
  });
}
