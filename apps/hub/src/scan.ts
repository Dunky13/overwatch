import type { z } from "zod";
import { discard, readCappedBody, type FetchLike, type FetchResponse } from "./http.ts";
import {
  SCAN_REGION_SIZES,
  ScanCapabilities,
  ScanColorMode,
  ScanDeviceState,
  ScanFormat,
  ScanIntent,
  type ScanSettings,
} from "@overwatch/protocol";

// eSCL (AirScan) client for a LAN scanner. The network goes through the hub's injectable fetch so tests never need a device.
export type ScanCaps = z.infer<typeof ScanCapabilities>;
export type ScanSettingsT = z.infer<typeof ScanSettings>;
export type ScanDeviceStateT = z.infer<typeof ScanDeviceState>;
export type ScanStatusSnapshot = { state: ScanDeviceStateT; adfState: string | null };
export type ScannedDoc = { data: Buffer; mime: "application/pdf" | "image/jpeg"; pages: number };

// `status` is the HTTP status the central error handler answers with.
export class ScanError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 502 | 503 = 502,
  ) {
    super(message);
  }
}

export const MAX_PAGES = 50;
export const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
export const MAX_XML_BYTES = 256 * 1024;
const CAPS_TTL_MS = 10 * 60_000;
const NS = `xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03" xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm"`;

// ---- XML extraction (no XML library: the replies are small, flat and Zod-validated afterwards) ----
const esc = (tag: string) => tag.replace(/[^\w]/g, "");
const blockOf = (xml: string, tag: string): string =>
  new RegExp(`<(?:\\w+:)?${esc(tag)}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${esc(tag)}>`).exec(xml)?.[1] ?? "";
const valuesOf = (xml: string, tag: string): string[] =>
  [...xml.matchAll(new RegExp(`<(?:\\w+:)?${esc(tag)}>\\s*([^<]*?)\\s*</(?:\\w+:)?${esc(tag)}>`, "g"))].map(
    (m) => m[1] ?? "",
  );
const firstOf = (xml: string, tag: string): string | null => valuesOf(xml, tag)[0] ?? null;
const known = <T extends string>(schema: z.ZodType<T>, values: string[]): T[] =>
  values.flatMap((v) => {
    const r = schema.safeParse(v);
    return r.success ? [r.data] : [];
  });
const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

function sourceCaps(xml: string) {
  if (!xml) return null;
  const res = valuesOf(blockOf(xml, "DiscreteResolutions"), "XResolution")
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
  return {
    colorModes: unique(known(ScanColorMode, valuesOf(blockOf(xml, "ColorModes"), "ColorMode"))),
    resolutions: unique(res).toSorted((a, b) => a - b),
    formats: unique(known(ScanFormat, valuesOf(blockOf(xml, "DocumentFormats"), "DocumentFormat"))),
    intents: unique(known(ScanIntent, valuesOf(blockOf(xml, "SupportedIntents"), "Intent"))),
    maxWidth: Number(firstOf(xml, "MaxWidth")),
    maxHeight: Number(firstOf(xml, "MaxHeight")),
    // MinPageWidth/Height are an HP addition; plain eSCL has MinWidth/MinHeight, and 1 means "no minimum".
    minPageWidth: Number(firstOf(xml, "MinPageWidth") ?? firstOf(xml, "MinWidth") ?? 1),
    minPageHeight: Number(firstOf(xml, "MinPageHeight") ?? firstOf(xml, "MinHeight") ?? 1),
  };
}

export function parseCapabilities(xml: string): ScanCaps {
  const r = ScanCapabilities.safeParse({
    platen: sourceCaps(blockOf(xml, "PlatenInputCaps")),
    adf: sourceCaps(blockOf(xml, "AdfSimplexInputCaps")),
  });
  if (!r.success || (!r.data.platen && !r.data.adf))
    throw new ScanError("Unrecognised scanner capabilities reply", 502);
  return r.data;
}

export function parseStatus(xml: string): ScanStatusSnapshot {
  const state = ScanDeviceState.safeParse(firstOf(xml, "State"));
  if (!state.success) throw new ScanError("Unrecognised scanner status reply", 502);
  return { state: state.data, adfState: firstOf(xml, "AdfState") };
}

// ---- Settings ----
const SOURCE_LABEL = { Platen: "Glass", Adf: "Feeder" } as const;
const COLOR_LABEL = { RGB24: "Color", Grayscale8: "Grayscale", BlackAndWhite1: "Black & white" } as const;
const REGION_LABEL = { a4: "A4", letter: "Letter", a5: "A5", photo10x15: "10x15 photo", full: "Full glass" } as const;

export const summarize = (s: ScanSettingsT): string =>
  `${SOURCE_LABEL[s.source]}, ${COLOR_LABEL[s.colorMode]}, ${s.resolution} dpi, ${REGION_LABEL[s.region]}`;

const sourceCapsOf = (caps: ScanCaps, source: ScanSettingsT["source"]) =>
  source === "Platen" ? caps.platen : caps.adf;

// Region in 1/300 inch. validateSettings has already checked it fits the source, so nothing is silently clamped.
export function regionSize(s: ScanSettingsT, caps: ScanCaps): [number, number] {
  const c = sourceCapsOf(caps, s.source);
  if (!c) throw new ScanError("This scanner has no such source", 400);
  if (s.region === "full") return [c.maxWidth, c.maxHeight];
  const [w, h] = SCAN_REGION_SIZES[s.region];
  return [w, h];
}

export function validateSettings(s: ScanSettingsT, caps: ScanCaps, adfState: string | null): void {
  const c = sourceCapsOf(caps, s.source);
  if (!c) throw new ScanError(`This scanner has no ${s.source === "Adf" ? "document feeder" : "glass"}`, 400);
  if (!c.resolutions.includes(s.resolution))
    throw new ScanError(`Resolution ${s.resolution} dpi is not available for this source`, 400);
  if (!c.colorModes.includes(s.colorMode)) throw new ScanError("Colour mode is not available for this source", 400);
  if (!c.formats.includes(s.format)) throw new ScanError("File format is not available for this source", 400);
  if (!c.intents.includes(s.intent)) throw new ScanError("Scan type is not available for this source", 400);
  const [w, h] = regionSize(s, caps);
  if (w > c.maxWidth || h > c.maxHeight || w < c.minPageWidth || h < c.minPageHeight)
    throw new ScanError("That size does not fit this source", 400);
  if (s.source === "Adf" && adfState !== "ScannerAdfLoaded") throw new ScanError("The document feeder is empty", 409);
}

// Built only from validated enums and integers: nothing user-controlled is ever interpolated as text.
export function buildSettingsXml(s: ScanSettingsT, caps: ScanCaps): string {
  const [w, h] = regionSize(s, caps);
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<scan:ScanSettings ${NS}>`,
    `  <pwg:Version>2.62</pwg:Version>`,
    `  <pwg:ScanRegions><pwg:ScanRegion><pwg:XOffset>0</pwg:XOffset><pwg:YOffset>0</pwg:YOffset><pwg:Width>${w}</pwg:Width><pwg:Height>${h}</pwg:Height><pwg:ContentRegionUnits>escl:ThreeHundredthsOfInches</pwg:ContentRegionUnits></pwg:ScanRegion></pwg:ScanRegions>`,
    `  <pwg:InputSource>${s.source}</pwg:InputSource>`,
    `  <scan:ColorMode>${s.colorMode}</scan:ColorMode>`,
    `  <scan:XResolution>${s.resolution}</scan:XResolution><scan:YResolution>${s.resolution}</scan:YResolution>`,
    `  <pwg:DocumentFormat>${s.format}</pwg:DocumentFormat>`,
    `  <scan:DocumentFormatExt>${s.format}</scan:DocumentFormatExt>`,
    `  <scan:Intent>${s.intent}</scan:Intent>`,
    `</scan:ScanSettings>`,
  ].join("\n");
}

// ---- Location guard ----
const effectivePort = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");

// The job URL the scanner hands back must stay on the scanner (an attacker-controlled Location would otherwise make
// the hub fetch arbitrary internal URLs). Returns a canonical URL rebuilt from the configured origin.
export function jobUrlFrom(base: URL, location: string | null): string {
  let u: URL;
  try {
    u = new URL(location ?? "", base);
  } catch {
    throw new ScanError("Scanner returned an invalid job location", 502);
  }
  const prefix = `${base.pathname.replace(/\/+$/, "")}/ScanJobs/`;
  const ok =
    u.protocol === base.protocol &&
    u.hostname === base.hostname &&
    effectivePort(u) === effectivePort(base) &&
    !u.username &&
    !u.password &&
    !u.search &&
    !u.hash &&
    u.pathname.startsWith(prefix) &&
    u.pathname.length > prefix.length;
  if (!ok) throw new ScanError("Scanner returned a job location on another host; refusing to follow it", 502);
  return `${base.origin}${u.pathname.replace(/\/+$/, "")}`;
}

const MAGIC = { "application/pdf": "%PDF-", "image/jpeg": "\xff\xd8\xff" } as const;
// Compressed object streams hide page objects; one page is the floor.
const pdfPages = (b: Buffer): number =>
  Math.max(1, b.toString("latin1").match(/\/Type\s*\/Page(?![\w])/g)?.length ?? 0);

export { discard };

// The scanner's capped read: `label` names the configured limit in the error (the remaining budget would mislead).
export const readCapped = (
  r: FetchResponse,
  limit: number,
  label = `${Math.round(limit / 1024)} KiB`,
): Promise<Buffer> =>
  readCappedBody(r, limit, () => new ScanError(`Scanner reply is larger than ${label}; stopped`, 502));

export type ScanClientOptions = {
  fetch: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  requestTimeoutMs?: number; // status, capabilities, job creation
  documentTimeoutMs?: number; // one NextDocument (a 600 dpi colour page can take over a minute)
};

export function createScanClient(baseUrl: string, o: ScanClientOptions) {
  const base = new URL(baseUrl);
  const doFetch = o.fetch;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const requestMs = o.requestTimeoutMs ?? 10_000;
  const documentMs = o.documentTimeoutMs ?? 180_000;
  const root = base.origin + base.pathname.replace(/\/+$/, "");
  let cached: { at: number; caps: ScanCaps } | null = null;

  // Connection failures and timeouts both mean "off or unreachable". Redirects are never followed: a scanner has no
  // reason to redirect, and a redirect would sidestep the host check.
  const call = async (
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string },
    timeoutMs: number,
  ): Promise<FetchResponse> => {
    try {
      return await doFetch(url, { headers: {}, ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new ScanError("Scanner is off or unreachable", 503);
    }
  };
  const getXml = async (path: string): Promise<string> => {
    const r = await call(`${root}/${path}`, { method: "GET" }, requestMs);
    if (r.status !== 200) {
      await discard(r);
      throw r.status === 503
        ? new ScanError("Scanner is busy", 409)
        : new ScanError(`Scanner answered ${r.status} for ${path}`, 502);
    }
    return (await readCapped(r, MAX_XML_BYTES)).toString("utf8");
  };

  const client = {
    cachedCapabilities: (): ScanCaps | null => cached?.caps ?? null,
    async capabilities(): Promise<ScanCaps> {
      if (cached && now() - cached.at < CAPS_TTL_MS) return cached.caps;
      const caps = parseCapabilities(await getXml("ScannerCapabilities"));
      cached = { at: now(), caps };
      return caps;
    },
    async status(): Promise<ScanStatusSnapshot> {
      return parseStatus(await getXml("ScannerStatus"));
    },
    async scan(settings: ScanSettingsT): Promise<ScannedDoc[]> {
      const [caps, status] = await Promise.all([client.capabilities(), client.status()]);
      validateSettings(settings, caps, status.adfState);
      const body = buildSettingsXml(settings, caps);
      const created = await call(
        `${root}/ScanJobs`,
        { method: "POST", headers: { "content-type": "text/xml" }, body },
        requestMs,
      );
      await discard(created); // only the status and Location matter
      if (created.status === 503) throw new ScanError("Scanner is busy", 409);
      // Any 3xx lands here too: redirects are not followed.
      if (created.status !== 201) throw new ScanError(`Scanner refused the scan (${created.status})`, 502);
      const jobUrl = jobUrlFrom(base, created.headers?.get("location") ?? null);
      try {
        return await collect(jobUrl, settings.format);
      } catch (e) {
        await call(jobUrl, { method: "DELETE" }, requestMs).then(discard, () => undefined);
        throw e;
      }
    },
  };

  async function collect(jobUrl: string, format: ScanSettingsT["format"]): Promise<ScannedDoc[]> {
    const docs: ScannedDoc[] = [];
    let total = 0;
    for (let busyTries = 0; ;) {
      const r = await call(`${jobUrl}/NextDocument`, { method: "GET" }, documentMs);
      if (r.status === 404) {
        await discard(r);
        break;
      }
      if (r.status === 503) {
        await discard(r);
        if (busyTries++ >= 5) throw new ScanError("Scanner is busy", 409);
        await sleep(1000);
        continue;
      }
      if (r.status !== 200) {
        await discard(r);
        throw new ScanError(`Scanner answered ${r.status} while scanning`, 502);
      }
      // Judge the reply from its headers before reading any of the body.
      const mime = (r.headers?.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
      if (docs.length >= MAX_PAGES || mime !== format) {
        await discard(r);
        throw docs.length >= MAX_PAGES
          ? new ScanError(`More than ${MAX_PAGES} pages; stopped`, 502)
          : new ScanError(`Scanner returned something other than ${format}`, 502);
      }
      busyTries = 0;
      const data = await readCapped(r, MAX_TOTAL_BYTES - total, "200 MiB");
      total += data.length;
      if (data.toString("latin1", 0, MAGIC[format].length) !== MAGIC[format])
        throw new ScanError(`Scanner returned something other than ${format}`, 502);
      docs.push({ data, mime: format, pages: format === "application/pdf" ? pdfPages(data) : 1 });
    }
    if (docs.length === 0) throw new ScanError("The scanner returned no pages", 502);
    return docs;
  }
  return client;
}
export type ScanClient = ReturnType<typeof createScanClient>;
