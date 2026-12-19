import { z } from "zod";
import { pageRangesAscending, type PrintOption } from "@overwatch/protocol";
import { loadSetting, saveSetting } from "./persisted.ts";

type Option = z.infer<typeof PrintOption>;

// ---------- page sizes (mm, portrait) and friendly names ----------
type Size = { label: string; w: number; h: number };
export const SIZES: Record<string, Size> = {
  A4: { label: "A4", w: 210, h: 297 },
  A5: { label: "A5", w: 148, h: 210 },
  A6: { label: "A6", w: 105, h: 148 },
  B5: { label: "B5 (JIS)", w: 182, h: 257 },
  ISOB5: { label: "B5 (ISO)", w: 176, h: 250 },
  Letter: { label: "Letter", w: 215.9, h: 279.4 },
  Legal: { label: "Legal", w: 215.9, h: 355.6 },
  Executive: { label: "Executive", w: 184.2, h: 266.7 },
  Statement: { label: "Statement", w: 139.7, h: 215.9 },
  FanFoldGermanLegal: { label: "German legal fanfold", w: 215.9, h: 330.2 },
  "4x6": { label: "10 × 15 cm (4 × 6 in)", w: 101.6, h: 152.4 },
  "5x7": { label: "13 × 18 cm (5 × 7 in)", w: 127, h: 177.8 },
  "100x150mm": { label: "100 × 150 mm", w: 100, h: 150 },
  "4x5": { label: "10 × 13 cm (4 × 5 in)", w: 101.6, h: 127 },
  "4x12": { label: "10 × 30 cm (4 × 12 in)", w: 101.6, h: 304.8 },
  "5x8": { label: "13 × 20 cm (5 × 8 in)", w: 127, h: 203.2 },
  "8x10": { label: "20 × 25 cm (8 × 10 in)", w: 203.2, h: 254 },
  Postcard: { label: "Postcard (Hagaki)", w: 100, h: 148 },
  Env10: { label: "Envelope #10", w: 104.8, h: 241.3 },
  EnvDL: { label: "Envelope DL", w: 110, h: 220 },
  EnvC5: { label: "Envelope C5", w: 162, h: 229 },
  EnvC6: { label: "Envelope C6", w: 114, h: 162 },
  EnvMonarch: { label: "Envelope Monarch", w: 98.4, h: 190.5 },
  EnvPersonal: { label: "Envelope Personal", w: 92, h: 165 },
  EnvA2: { label: "Envelope A2", w: 111, h: 146 },
  EnvChou3: { label: "Envelope Chou 3", w: 120, h: 235 },
  EnvChou4: { label: "Envelope Chou 4", w: 90, h: 205 },
};
const BORDERLESS = ".Borderless";
export const baseSize = (key: string): string => key.replace(/\.Borderless$/, "");
export const sizeLabel = (key: string): string => SIZES[baseSize(key)]?.label ?? baseSize(key);
// A printer-reported size in mm (either orientation) -> the friendly name, else "W × H mm".
export function sizeFromMm(w: number | null, h: number | null): string | null {
  if (w === null || h === null) return null;
  const hit = Object.values(SIZES).find(
    (s) => (Math.abs(s.w - w) < 3 && Math.abs(s.h - h) < 3) || (Math.abs(s.w - h) < 3 && Math.abs(s.h - w) < 3),
  );
  return hit?.label ?? `${Math.round(w)} × ${Math.round(h)} mm`;
}

const MEDIA: Record<string, string> = {
  Stationery: "Plain paper",
  PhotographicGlossy: "Photo paper (glossy)",
  "Com.hp.specialtyGlossy": "HP Advanced Photo (glossy)",
  "Com.hp.specialtyMatte": "HP matte photo",
  StationeryLightweight: "Lightweight paper",
};
// IPP media-type keywords reported by the printer.
const MEDIA_IPP: Record<string, string> = {
  stationery: "Plain paper",
  "photographic-glossy": "Photo paper (glossy)",
  "com.hp.specialty-glossy": "HP Advanced Photo (glossy)",
  "com.hp.specialty-matte": "HP matte photo",
  "stationery-lightweight": "Lightweight paper",
};
export const mediaIppLabel = (k: string): string => MEDIA_IPP[k] ?? k;
const SLOTS: Record<string, string> = { Main: "Main tray", Photo: "Photo tray", Auto: "Automatic" };
const QUALITY: Record<string, string> = { Draft: "Draft", Normal: "Normal", High: "Best" };

export const CHOICE_LABELS: Record<string, Record<string, string>> = {
  MediaType: MEDIA,
  InputSlot: SLOTS,
  cupsPrintQuality: QUALITY,
};
export function choiceLabel(key: string, choice: string): string {
  if (key === "PageSize") return sizeLabel(choice);
  return CHOICE_LABELS[key]?.[choice] ?? choice;
}

// PPD keys with their own control, and keys hidden because an IPP control already does the same job.
export const MAIN_KEYS = ["PageSize", "InputSlot", "MediaType", "cupsPrintQuality"] as const;
export const HIDDEN_KEYS = ["ColorModel", "Duplex", "OutputBin"];

// ---------- settings ----------
export const Settings = z.object({
  copies: z.string(),
  orientation: z.enum(["auto", "portrait", "landscape"]),
  color: z.enum(["auto", "color", "monochrome"]),
  sides: z.enum(["one-sided", "two-sided-long-edge", "two-sided-short-edge"]),
  size: z.string(), // "" = printer default
  borderless: z.boolean(),
  slot: z.string(),
  media: z.string(),
  quality: z.string(),
  scaling: z.enum(["auto", "auto-fit", "fit", "fill", "none"]),
  numberUp: z.enum(["1", "2", "4", "6", "9", "16"]),
  pageRanges: z.string(),
  pageSet: z.enum(["all", "odd", "even"]),
  reverse: z.boolean(),
  advanced: z.record(z.string(), z.string()),
});
export type Settings = z.infer<typeof Settings>;

export const DEFAULTS: Settings = {
  copies: "1",
  orientation: "auto",
  color: "auto",
  sides: "one-sided",
  size: "",
  borderless: false,
  slot: "",
  media: "",
  quality: "",
  scaling: "auto",
  numberUp: "1",
  pageRanges: "",
  pageSet: "all",
  reverse: false,
  advanced: {},
};

export const RANGE_RE = /^\d+(-\d+)?(,\d+(-\d+)?)*$/;
export const copiesValid = (s: string): boolean => /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 99;
// Same rule as the hub: pages start at 1 and ranges do not descend.
export const rangeValid = (s: string): boolean =>
  s === "" || (s.length <= 100 && RANGE_RE.test(s) && pageRangesAscending(s));

// Drops PPD choices the printer does not offer (stale localStorage, different queue).
export function sanitize(s: Settings, options: Option[]): Settings {
  if (options.length === 0) return s;
  const has = (key: string, choice: string) => options.find((o) => o.key === key)?.choices.includes(choice) ?? false;
  const keep = (key: string, v: string) => (v === "" || has(key, v) ? v : "");
  const size = keep("PageSize", s.size);
  return {
    ...s,
    size,
    borderless: s.borderless && size !== "" && has("PageSize", size + BORDERLESS),
    slot: keep("InputSlot", s.slot),
    media: keep("MediaType", s.media),
    quality: keep("cupsPrintQuality", s.quality),
    advanced: Object.fromEntries(Object.entries(s.advanced).filter(([k, v]) => has(k, v))),
  };
}

// Only non-default values are sent, so the hub's defaults and the printer's own defaults apply otherwise.
// `image`: page selection and pages-per-sheet are ignored (or shrink the photo) for images, so they are not sent.
export function toQuery(s: Settings, image = false): URLSearchParams {
  const q = new URLSearchParams({ copies: s.copies, orientation: s.orientation, color: s.color, sides: s.sides });
  if (!image && s.pageRanges) q.set("pageRanges", s.pageRanges);
  if (!image && s.numberUp !== "1") q.set("numberUp", s.numberUp);
  if (!image && s.pageSet !== "all") q.set("pageSet", s.pageSet);
  if (s.reverse) q.set("outputOrder", "reverse");
  if (s.scaling !== "auto") q.set("printScaling", s.scaling);
  if (s.size) q.set("ppd.PageSize", s.size + (s.borderless ? BORDERLESS : ""));
  if (s.slot) q.set("ppd.InputSlot", s.slot);
  if (s.media) q.set("ppd.MediaType", s.media);
  if (s.quality) q.set("ppd.cupsPrintQuality", s.quality);
  for (const [k, v] of Object.entries(s.advanced)) q.set(`ppd.${k}`, v);
  return q;
}

// ---------- presets (applied only where the printer offers the choice) ----------
export type Preset = { name: string; patch: (has: (key: string, choice: string) => boolean) => Partial<Settings> };
const pick = (has: (k: string, c: string) => boolean, key: string, choice: string) => (has(key, choice) ? choice : "");
export const PRESETS: Preset[] = [
  {
    name: "Document",
    patch: (h) => ({
      size: pick(h, "PageSize", "A4"),
      media: pick(h, "MediaType", "Stationery"),
      slot: pick(h, "InputSlot", "Main"),
      quality: pick(h, "cupsPrintQuality", "Normal"),
    }),
  },
  {
    name: "Draft B&W",
    patch: (h) => ({
      quality: pick(h, "cupsPrintQuality", "Draft"),
      color: "monochrome",
      sides: "two-sided-long-edge",
    }),
  },
  {
    name: "Photo 10×15",
    patch: (h) => ({
      size: pick(h, "PageSize", "4x6"),
      borderless: h("PageSize", "4x6.Borderless"),
      media: pick(h, "MediaType", "PhotographicGlossy"),
      slot: pick(h, "InputSlot", "Photo"),
      quality: pick(h, "cupsPrintQuality", "High"),
      color: "color",
      scaling: "fill",
    }),
  },
  {
    name: "Photo A4",
    patch: (h) => ({
      size: pick(h, "PageSize", "A4"),
      borderless: h("PageSize", "A4.Borderless"),
      media: pick(h, "MediaType", "PhotographicGlossy"),
      quality: pick(h, "cupsPrintQuality", "High"),
      color: "color",
    }),
  },
];
export function applyPreset(current: Settings, preset: Preset, options: Option[]): Settings {
  const has = (key: string, choice: string) => options.find((o) => o.key === key)?.choices.includes(choice) ?? false;
  return { ...DEFAULTS, copies: current.copies, ...preset.patch(has) };
}

// ---------- last-used settings ----------
const STORAGE_KEY = "overwatch.print.settings";
export const loadSettings = (): Settings => loadSetting(STORAGE_KEY, Settings) ?? DEFAULTS;
export const saveSettings = (s: Settings | null): void => saveSetting(STORAGE_KEY, s);

// Page box for the preview: portrait mm of the chosen size (A4 until chosen).
export function pageMm(s: Settings): { w: number; h: number } {
  const size = SIZES[baseSize(s.size)];
  return size ? { w: size.w, h: size.h } : { w: 210, h: 297 };
}
