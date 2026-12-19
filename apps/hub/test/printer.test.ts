import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { IntegrationSnapshot } from "@overwatch/protocol";
import { computeAttention } from "../src/attention.ts";
import type { FetchLike } from "../src/http.ts";
import {
  decodeResponse,
  encodeGetPrinterAttributes,
  getPrinterAttributes,
  IppError,
  printerAttributes,
} from "../src/ipp.ts";
import { readRow, readSnapshot } from "../src/integrations/store.ts";
import {
  buildPrinterInfo,
  parseConsumables,
  parseStatus,
  parseUsage,
  stateReason,
} from "../src/integrations/printer/parse.ts";
import { queryMetrics } from "../src/metrics.ts";
import { parseEnv } from "../src/env.ts";
import { baseEnv, makeApp } from "./helpers.ts";

const fx = (name: string) => readFileSync(new URL(`./fixtures/printer/${name}`, import.meta.url));
const ipp = new Uint8Array(fx("get-printer-attributes.ipp"));
const usage = fx("ProductUsageDyn.xml").toString("utf8");
const consumables = fx("ConsumableConfigDyn.xml").toString("utf8");
const status = fx("ProductStatusDyn.xml").toString("utf8");
const now = new Date("2026-12-14T18:20:00Z");

describe("IPP codec", () => {
  it("encodes Get-Printer-Attributes to exact bytes", () => {
    const ascii = (s: string) => [...Buffer.from(s)];
    const expected = [
      [0x01, 0x01, 0x00, 0x0b, 0, 0, 0, 7, 0x01],
      [0x47, 0, 18, ...ascii("attributes-charset"), 0, 5, ...ascii("utf-8")],
      [0x48, 0, 27, ...ascii("attributes-natural-language"), 0, 2, ...ascii("en")],
      [0x45, 0, 11, ...ascii("printer-uri"), 0, 21, ...ascii("ipp://h:631/ipp/print")],
      [0x44, 0, 20, ...ascii("requested-attributes"), 0, 13, ...ascii("printer-state")],
      [0x44, 0, 0, 0, 21, ...ascii("printer-state-reasons")],
      [0x03],
    ].flat();
    const out = encodeGetPrinterAttributes(7, "ipp://h:631/ipp/print", ["printer-state", "printer-state-reasons"]);
    expect([...out]).toEqual(expected);
  });

  it("decodes the real response: scalars, multi-values, ranges, resolutions, dates, collections", () => {
    const res = decodeResponse(ipp);
    expect(res.status).toBe(0);
    const a = printerAttributes(res);
    expect(a.get("printer-make-and-model")).toEqual(["HP ENVY Photo 7800 series"]);
    expect(a.get("printer-state")).toEqual([3]);
    expect(a.get("printer-is-accepting-jobs")).toEqual([true]);
    expect(a.get("sides-supported")).toEqual(["one-sided", "two-sided-short-edge", "two-sided-long-edge"]);
    expect(a.get("marker-levels")).toEqual([40, -2]);
    expect(a.get("copies-supported")).toEqual([{ low: 1, high: 99 }]);
    expect(a.get("printer-resolution-default")).toEqual([{ x: 600, y: 600, unit: 3 }]);
    expect(a.get("printer-current-time")).toEqual(["2026-12-14T18:16:12.000Z"]);
    const ready = a.get("media-col-ready")?.[0];
    expect(ready instanceof Map && ready.get("media-source")).toEqual(["main"]);
    const size = ready instanceof Map ? ready.get("media-size")?.[0] : null;
    expect(size instanceof Map && size.get("x-dimension")).toEqual([21000]);
    // the attribute after a collection value is still read correctly
    expect(a.get("finishings-col-supported")).toEqual(["finishing-template"]);
  });

  it("rejects collections nested deeper than 8", () => {
    const nest = (levels: number) => {
      const b: number[] = [1, 1, 0, 0, 0, 0, 0, 1, 0x04, 0x34, 0, 1, 0x78, 0, 0]; // attr "x" begCollection
      for (let i = 0; i < levels; i++) b.push(0x4a, 0, 0, 0, 1, 0x6d, 0x34, 0, 0, 0, 0); // member "m" = collection
      for (let i = 0; i <= levels; i++) b.push(0x37, 0, 0, 0, 0);
      b.push(0x03);
      return Uint8Array.from(b);
    };
    expect(() => decodeResponse(nest(7))).not.toThrow();
    expect(() => decodeResponse(nest(9))).toThrow(/nested too deeply/);
  });

  it("refuses oversized responses by content-length and by actual size", async () => {
    const reply =
      (size: number, header?: string): FetchLike =>
      async () => ({
        ok: true,
        status: 200,
        headers: { get: (n) => (n === "content-length" ? (header ?? null) : null) },
        text: async () => "",
        arrayBuffer: async () => new ArrayBuffer(size),
      });
    await expect(getPrinterAttributes(reply(10, "300000"), "x", [])).rejects.toThrow(/too large/);
    await expect(getPrinterAttributes(reply(300_000), "x", [])).rejects.toThrow(/too large/);
  });

  it("rejects truncated messages", () => {
    expect(() => decodeResponse(ipp.subarray(0, 100))).toThrow(IppError);
  });

  it("posts to :631/ipp/print and fails on HTTP or IPP errors", async () => {
    const seen: { url: string; type: string | undefined; body: unknown }[] = [];
    const ok: FetchLike = async (url, init) => {
      seen.push({ url, type: init.headers["content-type"], body: init.body });
      return { ok: true, status: 200, text: async () => "", arrayBuffer: async () => new Uint8Array(ipp).buffer };
    };
    const attrs = await getPrinterAttributes(ok, "10.100.220.7", ["printer-state"]);
    expect(attrs.get("printer-state")).toEqual([3]);
    expect(seen[0]).toMatchObject({ url: "http://10.100.220.7:631/ipp/print", type: "application/ipp" });
    const bad: FetchLike = async () => ({
      ok: false,
      status: 503,
      text: async () => "",
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    await expect(getPrinterAttributes(bad, "x", [])).rejects.toThrow(/HTTP 503/);
  });
});

describe("HP LEDM parsers", () => {
  it("reads page counters from the right subunit", () => {
    expect(parseUsage(usage)).toEqual({
      total: 1079,
      color: 730,
      mono: 0,
      simplexSheets: 756,
      duplexSheets: 141,
      jams: 1,
      mispicks: 13,
      scans: 214,
      flatbedScans: 204,
      adfScans: 10,
    });
    expect(parseUsage("<nothing/>")).toBeNull();
  });
  it("reads cartridges", () => {
    expect(parseConsumables(consumables)).toEqual([
      { label: "CMY", cartridge: "303XL", level: 40, state: "used", refilled: false },
      { label: "K", cartridge: "303", level: 0, state: "refilledBlack", refilled: true },
    ]);
  });
  it("reads status categories and alerts", () => {
    const s = parseStatus(status);
    expect(s.categories).toEqual(["trayEmpty", "inPowerSave"]);
    expect(s.alerts.map((a) => a.id)).toEqual(["trayEmpty", "cartridgeCounterfeitQuestion", "usedConsumable"]);
    expect(s.alerts[0]).toMatchObject({ severity: "Warning", bin: "PhotoTray" });
    expect(s.alerts[1]).toMatchObject({ marker: "Black" });
  });
});

describe("printer snapshot", () => {
  const attrs = printerAttributes(decodeResponse(ipp));
  const full = buildPrinterInfo(
    attrs,
    { usage: parseUsage(usage), consumables: parseConsumables(consumables), status: parseStatus(status) },
    now,
  );
  it("combines IPP and LEDM", () => {
    expect(full).toMatchObject({
      model: "HP ENVY Photo 7800 series",
      firmware: "PALSUPPPXN003.2208A.00",
      state: "idle",
      powerSave: true,
      ppm: { mono: 15, color: 10 },
      uptimeSec: 2653,
      ewsUrl: "http://10.100.220.7/#hId-pgAirPrint",
      supplyUrl: "http://10.100.220.7/#hId-pgInkConsumables",
      lastSeen: now.toISOString(),
    });
    // media-empty-report is dropped: the per-tray status already says which tray is empty
    expect(full.stateReasons).toEqual([]);
    expect(full.markers).toEqual([
      {
        name: "tri-color ink",
        colors: ["#00FFFF", "#FF00FF", "#FFFF00"],
        level: 40,
        low: 1,
        high: 100,
        cartridge: "303XL",
        state: "used",
        refilled: false,
      },
      {
        name: "black ink",
        colors: ["#000000"],
        level: null,
        low: 1,
        high: 100,
        cartridge: "303",
        state: "refilledBlack",
        refilled: true,
      },
    ]);
    expect(full.trays).toEqual([
      { name: "Main tray", widthMm: 210, heightMm: 297, mediaType: "stationery", status: "ok" },
      { name: "Photo tray", widthMm: 100, heightMm: 150, mediaType: null, status: "empty" },
    ]);
    expect(full.alerts.map((a) => a.text)).toEqual([
      "Tray empty (Photo tray)",
      "Cartridge authenticity unconfirmed (answer on the printer display)",
      "Used cartridge installed",
    ]);
    expect(full.counters?.total).toBe(1079);
    expect(full.mediaReady).toEqual(["iso_a4_210x297mm"]);
  });
  it("works without LEDM", () => {
    const ipponly = buildPrinterInfo(attrs, { usage: null, consumables: null, status: null }, now);
    expect(ipponly.counters).toBeNull();
    expect(ipponly.markers[0]?.cartridge).toBeNull();
    expect(ipponly.trays.every((t) => t.status === "unknown")).toBe(true);
    expect(ipponly.powerSave).toBe(false);
    // without LEDM the IPP alert text is the fallback, and the generic tray wording applies
    expect(ipponly.alerts.map((a) => a.text)).toEqual(["Previously Used Genuine HP Cartridge Installed"]);
    expect(ipponly.stateReasons).toEqual([
      { keyword: "media-empty", severity: "report", text: "A paper tray is empty" },
    ]);
  });
  it("splits state reason severity", () => {
    expect(stateReason("media-jam-error")).toMatchObject({
      keyword: "media-jam",
      severity: "error",
      text: "Paper jam",
    });
    expect(stateReason("marker-supply-low-warning").severity).toBe("warning");
    expect(stateReason("sleep-mode")).toMatchObject({ severity: "report" });
  });
});

describe("printer integration", () => {
  const env = { ...baseEnv, PRINTER_URL: "http://10.100.220.7" };
  function printerFetch(on: { value: boolean }): FetchLike {
    const reply = (buf: Buffer) => ({
      ok: true,
      status: 200,
      text: async () => buf.toString("utf8"),
      arrayBuffer: async () => new Uint8Array(buf).buffer,
    });
    return async (url) => {
      if (!on.value) throw new Error("connect ETIMEDOUT");
      if (url.endsWith(":631/ipp/print")) return reply(fx("get-printer-attributes.ipp"));
      const page = /DevMgmt\/(\w+\.xml)$/.exec(url)?.[1];
      if (page === "ProductUsageDyn.xml" || page === "ConsumableConfigDyn.xml" || page === "ProductStatusDyn.xml")
        return reply(fx(page));
      return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
    };
  }

  it("only accepts an http:// PRINTER_URL", () => {
    expect(() => parseEnv({ ...baseEnv, PRINTER_URL: "https://10.100.220.7" })).toThrow(/http:\/\//);
    expect(parseEnv({ ...baseEnv, PRINTER_URL: "http://10.100.220.7" }).printer).toEqual({
      url: "http://10.100.220.7",
    });
  });

  it("ignores LEDM pages over 1 MiB", async () => {
    const f = printerFetch({ value: true });
    const fetch: FetchLike = async (url, init) =>
      url.includes("ProductUsageDyn")
        ? {
            ok: true,
            status: 200,
            text: async () => "x".repeat(1024 * 1024 + 1),
            arrayBuffer: async () => new ArrayBuffer(0),
          }
        : f(url, init);
    const { runtimes, db } = await makeApp({ env, fetch, now: () => now });
    await runtimes.find((r) => r.id === "printer")?.poll();
    const snap = readSnapshot(db, "printer");
    expect(snap?.id === "printer" && snap.data.counters).toBeNull();
    expect(snap?.id === "printer" && snap.data.markers[0]?.cartridge).toBe("303XL");
  });

  it("is not configured without PRINTER_URL", async () => {
    const { runtimes } = await makeApp();
    expect(runtimes.find((r) => r.id === "printer")).toMatchObject({
      configured: false,
      reason: "PRINTER_URL not set",
    });
  });

  it("stores a snapshot and metrics, and keeps the last good snapshot while the printer is off", async () => {
    const on = { value: true };
    const { runtimes, db } = await makeApp({ env, fetch: printerFetch(on), now: () => now });
    const rt = runtimes.find((r) => r.id === "printer");
    await rt?.poll();
    const first = readSnapshot(db, "printer");
    expect(first?.id === "printer" && first.data.markers[0]?.level).toBe(40);
    expect(readRow(db, "printer")?.status).toBe("ok");
    const t = now.getTime();
    const ink = queryMetrics(db, {
      series: "printer.ink",
      scope: "tri-color ink",
      from: t - 1000,
      to: t + 1000,
      now: t,
    });
    expect(ink.points.map((p) => p.v)).toEqual([40]);
    // an unknown level (-2) writes no sample
    expect(
      queryMetrics(db, { series: "printer.ink", scope: "black ink", from: t - 1000, to: t + 1000, now: t }).points,
    ).toEqual([]);
    expect(
      queryMetrics(db, { series: "printer.pages", scope: "printer", from: t - 1000, to: t + 1000, now: t }).points.map(
        (p) => p.v,
      ),
    ).toEqual([1079]);

    on.value = false;
    await rt?.poll();
    const row = readRow(db, "printer");
    expect(row?.status).toBe("error");
    expect(row?.lastError).toMatch(/ETIMEDOUT/);
    expect(readSnapshot(db, "printer")).toEqual(first);
  });

  it("treats missing LEDM pages as null parts, not a failed poll", async () => {
    const f = printerFetch({ value: true });
    const fetch: FetchLike = async (url, init) =>
      url.includes("/DevMgmt/")
        ? { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) }
        : f(url, init);
    const { runtimes, db } = await makeApp({ env, fetch, now: () => now });
    await runtimes.find((r) => r.id === "printer")?.poll();
    const snap = readSnapshot(db, "printer");
    expect(snap?.id === "printer" && snap.data.counters).toBeNull();
    expect(readRow(db, "printer")?.status).toBe("ok");
  });
});

describe("printer attention rules", () => {
  const info = (over: Partial<Extract<IntegrationSnapshot, { id: "printer" }>["data"]>): IntegrationSnapshot => {
    const base = buildPrinterInfo(
      printerAttributes(decodeResponse(ipp)),
      { usage: null, consumables: null, status: null },
      now,
    );
    return { id: "printer", data: { ...base, ...over } };
  };
  const run = (s: IntegrationSnapshot) =>
    computeAttention({ now, hosts: [], snapshots: [s], statuses: [], guestsRunningYesterday: new Set() }).filter((i) =>
      i.kind.startsWith("printer"),
    );
  const marker = (level: number | null) => ({
    name: "black ink",
    colors: ["#000000"],
    level,
    low: 1,
    high: 100,
    cartridge: "303",
    state: null,
    refilled: null,
  });

  it("flags low known ink, not unknown or healthy levels", () => {
    expect(run(info({ markers: [marker(40)] }))).toEqual([]);
    expect(run(info({ markers: [marker(null)] }))).toEqual([]);
    expect(run(info({ markers: [marker(10)] }))).toMatchObject([{ kind: "printer-ink", severity: "warn" }]);
    expect(run(info({ markers: [marker(1)] }))).toMatchObject([{ kind: "printer-ink", severity: "critical" }]);
  });
  it("flags error state reasons but never -report", () => {
    const reasons = [
      stateReason("media-empty-report"),
      stateReason("media-jam-error"),
      stateReason("marker-supply-low-warning"),
    ];
    const items = run(info({ stateReasons: reasons, markers: [] }));
    expect(items.map((i) => i.id)).toEqual(["printer-reason:media-jam"]);
  });
});
