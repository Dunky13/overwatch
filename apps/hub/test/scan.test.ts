import { mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { ScanSettings } from "@overwatch/protocol";
import type { z } from "zod";
import { auditLog, scans } from "../src/db/schema.ts";
import { createPrintClient, type Runner } from "../src/print.ts";
import {
  buildSettingsXml,
  createScanClient,
  jobUrlFrom,
  parseCapabilities,
  parseStatus,
  ScanError,
  MAX_XML_BYTES,
  readCapped,
  discard,
} from "../src/scan.ts";
import { createScanStore, MAX_STORE_BYTES, RETENTION_MS } from "../src/scans.ts";
import type { FetchLike, FetchResponse } from "../src/http.ts";
import { baseEnv, makeApp } from "./helpers.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/escl/${name}`, import.meta.url), "utf8");
const CAPS = fixture("ScannerCapabilities.xml");
const STATUS = fixture("ScannerStatus.xml"); // Idle, ScannerAdfEmpty
const STATUS_LOADED = STATUS.replace("ScannerAdfEmpty", "ScannerAdfLoaded");
const BASE = "http://10.100.220.7/eSCL";
const LOC = "http://10.100.220.7:80/eSCL/ScanJobs/abc-123";

type Settings = z.infer<typeof ScanSettings>;
const doc: Settings = {
  source: "Platen",
  colorMode: "Grayscale8",
  resolution: 75,
  format: "application/pdf",
  intent: "Document",
  region: "a4",
};
const pdf = (pages: number) => Buffer.from(`%PDF-1.4\n${"<< /Type /Page >>\n".repeat(pages)}<< /Type /Pages >>`);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

const res = (status: number, body: string | Buffer = "", headers: Record<string, string> = {}): FetchResponse => ({
  ok: status < 400,
  status,
  headers: { get: (n) => headers[n.toLowerCase()] ?? null },
  text: async () => body.toString(),
  arrayBuffer: async () => new Uint8Array(Buffer.from(body)).buffer,
});

// Fake eSCL device: a queue of NextDocument answers after a 201.
function device(opts: { status?: string; pages?: FetchResponse[]; create?: FetchResponse } = {}) {
  const calls: { method: string; url: string; body?: string }[] = [];
  const pages = [...(opts.pages ?? [])];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ method: init.method, url, body: typeof init.body === "string" ? init.body : undefined });
    if (url.endsWith("/ScannerCapabilities")) return res(200, CAPS);
    if (url.endsWith("/ScannerStatus")) return res(200, opts.status ?? STATUS);
    if (url.endsWith("/ScanJobs")) return opts.create ?? res(201, "", { location: LOC });
    if (url.endsWith("/NextDocument")) return pages.shift() ?? res(404);
    if (init.method === "DELETE") return res(200);
    throw new Error(`unexpected ${init.method} ${url}`);
  };
  return { calls, fetch };
}
const pdfPage = (pages: number) => res(200, pdf(pages), { "content-type": "application/pdf" });
const jpegPage = () => res(200, jpeg, { "content-type": "image/jpeg" });

describe("eSCL parsing", () => {
  it("reads sources, colour modes, resolutions, formats, intents and limits from the real capabilities", () => {
    const caps = parseCapabilities(CAPS);
    expect(caps.platen).toEqual({
      colorModes: ["BlackAndWhite1", "Grayscale8", "RGB24"],
      resolutions: [75, 100, 150, 200, 300, 400, 600, 1200],
      formats: ["image/jpeg", "application/pdf"],
      intents: ["Document", "Photo", "TextAndGraphic"],
      maxWidth: 2550,
      maxHeight: 3508,
      minPageWidth: 8,
      minPageHeight: 8,
    });
    expect(caps.adf?.resolutions).toEqual([75, 100, 150, 200, 300, 400, 600]);
    expect(caps.adf?.maxHeight).toBe(4200);
    expect(() => parseCapabilities("<html/>")).toThrow(ScanError);
  });
  it("reads the scanner state and feeder state", () => {
    expect(parseStatus(STATUS)).toEqual({ state: "Idle", adfState: "ScannerAdfEmpty" });
    expect(() => parseStatus("<x/>")).toThrow(ScanError);
  });
  it("builds the exact settings XML; full uses the real maximum", () => {
    const caps = parseCapabilities(CAPS);
    expect(buildSettingsXml(doc, caps)).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<scan:ScanSettings xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03" xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm">
  <pwg:Version>2.62</pwg:Version>
  <pwg:ScanRegions><pwg:ScanRegion><pwg:XOffset>0</pwg:XOffset><pwg:YOffset>0</pwg:YOffset><pwg:Width>2480</pwg:Width><pwg:Height>3508</pwg:Height><pwg:ContentRegionUnits>escl:ThreeHundredthsOfInches</pwg:ContentRegionUnits></pwg:ScanRegion></pwg:ScanRegions>
  <pwg:InputSource>Platen</pwg:InputSource>
  <scan:ColorMode>Grayscale8</scan:ColorMode>
  <scan:XResolution>75</scan:XResolution><scan:YResolution>75</scan:YResolution>
  <pwg:DocumentFormat>application/pdf</pwg:DocumentFormat>
  <scan:DocumentFormatExt>application/pdf</scan:DocumentFormatExt>
  <scan:Intent>Document</scan:Intent>
</scan:ScanSettings>`);
    expect(buildSettingsXml({ ...doc, region: "full" }, caps)).toContain(
      "<pwg:Width>2550</pwg:Width><pwg:Height>3508</",
    );
    expect(buildSettingsXml({ ...doc, source: "Adf", region: "full" }, caps)).toContain("<pwg:Height>4200</");
    expect(buildSettingsXml({ ...doc, region: "letter" }, caps)).toContain("<pwg:Height>3300</");
    expect(caps.adf).toMatchObject({ minPageWidth: 1748, minPageHeight: 2480 });
  });
});

describe("capped reads", () => {
  const stream = (chunks: number, size: number, onPull: () => void): FetchResponse => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => "",
    arrayBuffer: async () => new ArrayBuffer(0),
    body: (async function* () {
      for (let i = 0; i < chunks; i++) {
        onPull();
        yield new Uint8Array(size);
      }
    })(),
  });
  it("refuses a declared length over the budget without reading the body", async () => {
    let pulled = 0;
    const r = {
      ...stream(10, 10, () => pulled++),
      headers: { get: (n: string) => (n === "content-length" ? "999" : null) },
    };
    await expect(readCapped(r, 100)).rejects.toMatchObject({ status: 502 });
    expect(pulled).toBe(0);
  });
  it("stops reading a stream the moment it overruns, however long it is", async () => {
    let pulled = 0;
    await expect(
      readCapped(
        stream(1_000_000, 10, () => pulled++),
        100,
      ),
    ).rejects.toMatchObject({ status: 502 });
    expect(pulled).toBe(11);
    expect(
      (
        await readCapped(
          stream(3, 10, () => {}),
          100,
        )
      ).length,
    ).toBe(30);
  });
  it("caps capabilities and status replies at 256 KiB", async () => {
    const huge: FetchLike = async () => stream(100, 8192, () => {});
    const c = createScanClient(BASE, { fetch: huge });
    expect(MAX_XML_BYTES).toBe(256 * 1024);
    await expect(c.status()).rejects.toMatchObject({ status: 502 });
    await expect(c.capabilities()).rejects.toMatchObject({ status: 502 });
  });
  it("aborts a scan whose page streams past the remaining budget and deletes the job", async () => {
    const d = device({
      pages: [{ ...stream(1_000_000, 1024 * 1024, () => {}), headers: { get: () => "application/pdf" } }],
    });
    await expect(createScanClient(BASE, { fetch: d.fetch }).scan(doc)).rejects.toMatchObject({ status: 502 });
    expect(d.calls.at(-1)?.method).toBe("DELETE");
  });
});

describe("capabilities without HP's extra elements", () => {
  it("keeps every capability when Min* elements are absent, falling back to MinWidth/MinHeight, else 1", () => {
    const bare = CAPS.replace(/<scan:Min(Page)?(Width|Height)>\d+<\/scan:Min(Page)?(Width|Height)>/g, "");
    expect(bare).not.toMatch(/Min(Page)?(Width|Height)/);
    const caps = parseCapabilities(bare);
    expect(caps.platen).toMatchObject({ minPageWidth: 1, minPageHeight: 1, maxHeight: 3508 });
    expect(caps.adf).toMatchObject({ minPageWidth: 1, minPageHeight: 1, maxHeight: 4200 });
    const plain = CAPS.replace(/<scan:MinPage(Width|Height)>\d+<\/scan:MinPage(Width|Height)>/g, "");
    expect(parseCapabilities(plain).adf).toMatchObject({ minPageWidth: 8, minPageHeight: 8 });
  });
});

describe("response bodies", () => {
  const withBody = (over: Partial<FetchResponse>, chunks = 0) => {
    const cancelled = { n: 0, pulled: 0 };
    const r: FetchResponse = {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "",
      arrayBuffer: async () => new ArrayBuffer(0),
      body: Object.assign(
        (async function* () {
          for (let i = 0; i < chunks; i++) {
            cancelled.pulled++;
            yield new Uint8Array(10);
          }
        })(),
        { cancel: async () => void cancelled.n++ },
      ),
      ...over,
    };
    return { r, cancelled };
  };
  it("cancels the body of an over-limit Content-Length before throwing", async () => {
    const { r, cancelled } = withBody({ headers: { get: (n) => (n === "content-length" ? "5000" : null) } }, 5);
    await expect(readCapped(r, 100)).rejects.toMatchObject({ status: 502 });
    expect(cancelled).toEqual({ n: 1, pulled: 0 });
    const plain = withBody({});
    await discard(plain.r);
    expect(plain.cancelled.n).toBe(1);
  });
  it("releases the body of busy, end-of-job and error answers", async () => {
    for (const [status, pagesBefore] of [
      [503, 0],
      [500, 0],
      [404, 1],
    ] as const) {
      const x = withBody({ status, ok: status < 400 });
      const d = device({
        pages: [...Array.from({ length: pagesBefore }, () => pdfPage(1)), x.r, x.r, x.r, x.r, x.r, x.r, x.r],
      });
      await createScanClient(BASE, { fetch: d.fetch, sleep: async () => {} })
        .scan(doc)
        .catch(() => undefined);
      expect(x.cancelled.n).toBeGreaterThan(0);
    }
    const status = withBody({ status: 503, ok: false });
    const c = createScanClient(BASE, { fetch: async () => status.r });
    await expect(c.status()).rejects.toMatchObject({ status: 409 });
    expect(status.cancelled.n).toBe(1);
  });
  it("rejects a wrong content type without reading the page, and names the 200 MiB limit", async () => {
    const wrong = withBody({ headers: { get: () => "text/html" } }, 5);
    const d = device({ pages: [wrong.r] });
    await expect(createScanClient(BASE, { fetch: d.fetch }).scan(doc)).rejects.toThrow(/something other than/);
    expect(wrong.cancelled).toEqual({ n: 1, pulled: 0 });
    const huge = withBody({
      headers: { get: (n) => (n === "content-length" ? String(300 * 1024 * 1024) : "application/pdf") },
    });
    const d2 = device({ pages: [huge.r] });
    await expect(createScanClient(BASE, { fetch: d2.fetch }).scan(doc)).rejects.toThrow(/larger than 200 MiB/);
  });
  it("does not follow a redirect from job creation", async () => {
    const seen: { url: string; redirect?: string }[] = [];
    const base = device({ create: res(302, "", { location: "http://evil.example/steal" }) });
    const fetch: FetchLike = async (url, init) => (seen.push({ url, redirect: init.redirect }), base.fetch(url, init));
    await expect(createScanClient(BASE, { fetch }).scan(doc)).rejects.toMatchObject({ status: 502 });
    expect(seen.every((c) => c.redirect === "manual" && c.url.startsWith(BASE))).toBe(true);
  });
});

describe("Location guard", () => {
  const base = new URL(BASE);
  it("accepts the scanner's own host with :80, no port or a relative path", () => {
    expect(jobUrlFrom(base, LOC)).toBe("http://10.100.220.7/eSCL/ScanJobs/abc-123");
    expect(jobUrlFrom(base, "http://10.100.220.7/eSCL/ScanJobs/abc-123/")).toBe(
      "http://10.100.220.7/eSCL/ScanJobs/abc-123",
    );
    expect(jobUrlFrom(base, "/eSCL/ScanJobs/x")).toBe("http://10.100.220.7/eSCL/ScanJobs/x");
  });
  it.each([
    "http://evil.example/eSCL/ScanJobs/x",
    "http://10.100.220.8/eSCL/ScanJobs/x",
    "http://10.100.220.7:8080/eSCL/ScanJobs/x",
    "https://10.100.220.7/eSCL/ScanJobs/x",
    "http://user:pw@10.100.220.7/eSCL/ScanJobs/x",
    "http://10.100.220.7/other/path",
    "http://10.100.220.7/eSCL/ScanJobs/../../admin",
    "http://10.100.220.7/eSCL/ScanJobs/",
    "",
  ])("rejects %j", (loc) => {
    expect(() => jobUrlFrom(base, loc)).toThrow(ScanError);
  });
});

describe("scan client", () => {
  it("runs 201, 200, 404 and returns one PDF", async () => {
    const d = device({ pages: [pdfPage(1)] });
    const docs = await createScanClient(BASE, { fetch: d.fetch }).scan(doc);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ mime: "application/pdf", pages: 1 });
    const post = d.calls.find((c) => c.method === "POST");
    expect(post?.url).toBe(`${BASE}/ScanJobs`);
    expect(post?.body).toContain("<pwg:InputSource>Platen</pwg:InputSource>");
    expect(d.calls.filter((c) => c.url.endsWith("/NextDocument")).map((c) => c.url)).toEqual([
      "http://10.100.220.7/eSCL/ScanJobs/abc-123/NextDocument",
      "http://10.100.220.7/eSCL/ScanJobs/abc-123/NextDocument",
    ]);
  });
  it("caches capabilities for 10 minutes", async () => {
    let t = 0;
    const d = device();
    const c = createScanClient(BASE, { fetch: d.fetch, now: () => t });
    await c.capabilities();
    t = 9 * 60_000;
    await c.capabilities();
    t = 11 * 60_000;
    await c.capabilities();
    expect(d.calls.filter((x) => x.url.endsWith("/ScannerCapabilities"))).toHaveLength(2);
  });
  it("returns a 3-page feeder scan as one PDF with three pages, or as three JPEG files", async () => {
    const feeder: Settings = { ...doc, source: "Adf", resolution: 200 };
    const asPdf = await createScanClient(BASE, {
      fetch: device({ status: STATUS_LOADED, pages: [pdfPage(3)] }).fetch,
    }).scan(feeder);
    expect(asPdf.map((d) => d.pages)).toEqual([3]);
    const asJpeg = await createScanClient(BASE, {
      fetch: device({ status: STATUS_LOADED, pages: [jpegPage(), jpegPage(), jpegPage()] }).fetch,
    }).scan({ ...feeder, format: "image/jpeg" });
    expect(asJpeg.map((d) => [d.mime, d.pages])).toEqual(Array.from({ length: 3 }, () => ["image/jpeg", 1]));
  });
  it("rejects settings the source cannot do and an empty feeder before creating a job", async () => {
    const d = device({ status: STATUS, pages: [pdfPage(1)] });
    const c = createScanClient(BASE, { fetch: d.fetch });
    const fail = (s: Settings) =>
      c.scan(s).then(
        () => null,
        (e: unknown) => (e instanceof ScanError ? e : null),
      );
    expect((await fail({ ...doc, source: "Adf", resolution: 1200 }))?.status).toBe(400);
    expect((await fail({ ...doc, resolution: 123 }))?.status).toBe(400);
    expect((await fail({ ...doc, source: "Adf" }))?.status).toBe(409);
    // 10x15 is below the feeder's minimum page size.
    expect((await fail({ ...doc, source: "Adf", region: "photo10x15" }))?.status).toBe(400);
    expect(d.calls.some((x) => x.method === "POST")).toBe(false);
    expect(await c.scan({ ...doc, resolution: 1200 }).then(() => "ok")).toBe("ok");
  });
  it("maps a busy scanner to 409 and an unreachable one to 503", async () => {
    const busy = device({ create: res(503) });
    const e1 = await createScanClient(BASE, { fetch: busy.fetch })
      .scan(doc)
      .catch((e: unknown) => e);
    expect(e1).toMatchObject({ status: 409 });
    const down = createScanClient(BASE, {
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(await down.scan(doc).catch((e: unknown) => e)).toMatchObject({ status: 503 });
    expect(await down.status().catch((e: unknown) => e)).toMatchObject({ status: 503 });
  });
  it("retries NextDocument while busy, then gives up", async () => {
    const ok = device({ pages: [res(503), pdfPage(1)] });
    expect(await createScanClient(BASE, { fetch: ok.fetch, sleep: async () => {} }).scan(doc)).toHaveLength(1);
    const stuck = device({ pages: Array.from({ length: 6 }, () => res(503)) });
    expect(
      await createScanClient(BASE, { fetch: stuck.fetch, sleep: async () => {} })
        .scan(doc)
        .catch((e: unknown) => e),
    ).toMatchObject({ status: 409 });
    expect(stuck.calls.at(-1)?.method).toBe("DELETE");
  });
  it("refuses a foreign Location without contacting it", async () => {
    const d = device({ create: res(201, "", { location: "http://169.254.169.254/latest/meta-data" }) });
    const e = await createScanClient(BASE, { fetch: d.fetch })
      .scan(doc)
      .catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 502 });
    expect(d.calls.every((c) => c.url.startsWith(BASE))).toBe(true);
  });
  it("deletes the job on failure: wrong content, no pages, too many pages", async () => {
    const wrong = device({ pages: [res(200, "<html>", { "content-type": "application/pdf" })] });
    await expect(createScanClient(BASE, { fetch: wrong.fetch }).scan(doc)).rejects.toMatchObject({ status: 502 });
    expect(wrong.calls.at(-1)).toMatchObject({ method: "DELETE", url: "http://10.100.220.7/eSCL/ScanJobs/abc-123" });
    const none = device();
    await expect(createScanClient(BASE, { fetch: none.fetch }).scan(doc)).rejects.toMatchObject({ status: 502 });
    const many = device({ pages: Array.from({ length: 51 }, jpegPage) });
    await expect(createScanClient(BASE, { fetch: many.fetch }).scan({ ...doc, format: "image/jpeg" })).rejects.toThrow(
      /50 pages/,
    );
    expect(many.calls.at(-1)?.method).toBe("DELETE");
  });
});

describe("scan store", () => {
  const day = 24 * 3600_000;
  it("drops scans older than 7 days and, past 500 MB, the oldest first; files are 0600 with random names", async () => {
    let now = new Date("2026-12-14T10:00:00Z");
    const { db } = await makeApp();
    const dir = mkdtempSync(join(tmpdir(), "scan-store-"));
    const store = createScanStore(db, dir, () => now);
    const [old] = await store.add([{ data: pdf(1), mime: "application/pdf", pages: 1 }], "s");
    expect(statSync(join(dir, readdirSync(dir)[0] ?? "")).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)[0]).toMatch(/^[0-9a-f-]{36}\.pdf$/);
    now = new Date(now.getTime() + RETENTION_MS - day);
    const [fresh] = await store.add([{ data: jpeg, mime: "image/jpeg", pages: 1 }], "s");
    expect(store.list().map((s) => s.id)).toEqual([fresh?.id, old?.id]);
    now = new Date(now.getTime() + 2 * day); // old is now 8 days old
    await store.prune();
    expect(store.list().map((s) => s.id)).toEqual([fresh?.id]);
    expect(readdirSync(dir)).toHaveLength(1);
    // Size cap: fake a large row, then add one more; the oldest goes first.
    db.update(scans).set({ bytes: MAX_STORE_BYTES }).run();
    const [newest] = await store.add([{ data: jpeg, mime: "image/jpeg", pages: 1 }], "s");
    expect(store.list().map((s) => s.id)).toEqual([newest?.id]);
    expect(readdirSync(dir)).toHaveLength(1);
    utimesSync(dir, now, now);
  });
});

describe("scan store with a damaged row", () => {
  it("drops a row with an unknown mime and still applies retention to the rest", async () => {
    const { db } = await makeApp();
    const dir = mkdtempSync(join(tmpdir(), "scan-bad-"));
    const warnings: string[] = [];
    let now = new Date("2026-12-14T10:00:00Z");
    const store = createScanStore(
      db,
      dir,
      () => now,
      (m) => warnings.push(m),
    );
    const [old] = await store.add([{ data: pdf(1), mime: "application/pdf", pages: 1 }], "s");
    const badId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    db.insert(scans)
      .values({ id: badId, name: "x", mime: "text/html", bytes: 1, pages: 1, summary: "s", createdAt: now })
      .run();
    writeFileSync(join(dir, `${badId}.pdf`), "x");
    expect(store.list().map((s) => s.id)).toEqual([old?.id]);
    now = new Date(now.getTime() + RETENTION_MS + 1000);
    await store.prune();
    expect(warnings).toHaveLength(1);
    expect(db.select().from(scans).all()).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("scan store orphans", () => {
  it("removes stored-looking files without a row once they are old, and leaves everything else", async () => {
    const { db } = await makeApp();
    const dir = mkdtempSync(join(tmpdir(), "scan-orphans-"));
    const store = createScanStore(db, dir, () => new Date());
    const [kept] = await store.add([{ data: pdf(1), mime: "application/pdf", pages: 1 }], "s");
    const name = (n: string) => join(dir, n);
    const orphanOld = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pdf";
    const orphanNew = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg";
    writeFileSync(name(orphanOld), "x");
    writeFileSync(name(orphanNew), "x");
    writeFileSync(name("notes.txt"), "x");
    const old = new Date(Date.now() - 3600_000);
    utimesSync(name(orphanOld), old, old);
    await store.prune();
    expect(readdirSync(dir).toSorted()).toEqual([`${kept?.id}.pdf`, "notes.txt", orphanNew].toSorted());
  });
});

describe("scan routes", () => {
  const env = { ...baseEnv, SCANNER_URL: BASE, PRINT_QUEUE: "hp" };
  const body = {
    source: "Platen",
    colorMode: "Grayscale8",
    resolution: 75,
    format: "application/pdf",
    intent: "Document",
    region: "a4",
  };
  async function setup(d = device({ pages: [pdfPage(1)] }), e: Record<string, string> = env) {
    const calls: { cmd: string; args: string[] }[] = [];
    const run: Runner = async (cmd, args) => {
      calls.push({ cmd, args });
      return { stdout: cmd === "lp" ? "request id is hp-7 (1 file(s))\n" : "", stderr: "", code: 0 };
    };
    const scanDir = mkdtempSync(join(tmpdir(), "scan-routes-"));
    const ctx = await makeApp({
      env: e,
      overrides: { scan: createScanClient(BASE, { fetch: d.fetch }), scanDir, print: createPrintClient(run) },
    });
    return { ...ctx, calls, scanDir, d };
  }

  it("reports not configured without SCANNER_URL and refuses to scan", async () => {
    const { app } = await setup(undefined, baseEnv);
    // makeApp injects a client regardless; without SCANNER_URL the route must still not scan.
    const info = await app.inject({ method: "GET", url: "/api/scan" });
    expect(info.statusCode).toBe(200);
    expect(info.json().configured).toBe(false);
    expect((await app.inject({ method: "POST", url: "/api/scan", payload: body })).statusCode).toBe(503);
  });

  it("reports status and capabilities, and unreachable with 200", async () => {
    const { app } = await setup();
    const info = (await app.inject({ method: "GET", url: "/api/scan" })).json();
    expect(info).toMatchObject({
      configured: true,
      reachable: true,
      state: "Idle",
      adfState: "ScannerAdfEmpty",
      scanning: false,
    });
    expect(info.capabilities.platen.resolutions).toContain(1200);
    const down = await makeApp({
      env,
      overrides: {
        scan: createScanClient(BASE, {
          fetch: async () => {
            throw new Error("ECONNREFUSED");
          },
        }),
        scanDir: mkdtempSync(join(tmpdir(), "scan-routes-")),
      },
    });
    const off = await down.app.inject({ method: "GET", url: "/api/scan" });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ configured: true, reachable: false, state: null, capabilities: null });
    expect((await down.app.inject({ method: "POST", url: "/api/scan", payload: body })).statusCode).toBe(503);
  });

  it("scans, lists, serves with safe headers, prints a copy and deletes, auditing each", async () => {
    const { app, db, calls, scanDir } = await setup();
    const created = await app.inject({ method: "POST", url: "/api/scan", payload: body });
    expect(created.statusCode).toBe(201);
    const [file] = created.json().scans;
    expect(file).toMatchObject({ mime: "application/pdf", pages: 1, summary: "Glass, Grayscale, 75 dpi, A4" });
    expect(file.name).toMatch(/^scan-\d{8}-\d{6}\.pdf$/);
    expect((await app.inject({ method: "GET", url: "/api/scans" })).json().scans).toHaveLength(1);

    const inline = await app.inject({ method: "GET", url: `/api/scans/${file.id}/file` });
    expect(inline.statusCode).toBe(200);
    expect(inline.headers["content-type"]).toBe("application/pdf");
    expect(inline.headers["content-disposition"]).toBe(`inline; filename="${file.name}"`);
    expect(inline.headers["x-content-type-options"]).toBe("nosniff");
    expect(inline.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    const dl = await app.inject({ method: "GET", url: `/api/scans/${file.id}/file?download=1` });
    expect(dl.headers["content-disposition"]).toBe(`attachment; filename="${file.name}"`);

    const printed = await app.inject({
      method: "POST",
      url: `/api/scans/${file.id}/print`,
      payload: { copies: 2, sides: "two-sided-long-edge" },
    });
    expect(printed.statusCode).toBe(201);
    // A form or text post (no CORS preflight) is not accepted as a JSON body.
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/scans/${file.id}/print`,
          headers: { "content-type": "text/plain" },
          body: "copies=2",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: "POST", url: `/api/scans/${file.id}/print`, payload: { copies: 100 } })).statusCode,
    ).toBe(400);
    expect(printed.json()).toEqual({ jobId: 7 });
    const lp = calls.find((c) => c.cmd === "lp");
    expect(lp?.args).toEqual(
      expect.arrayContaining([
        "-d",
        "hp",
        "-n",
        "2",
        "-t",
        file.name,
        "-o",
        "sides=two-sided-long-edge",
        "--",
        join(scanDir, `${file.id}.pdf`),
      ]),
    );

    expect((await app.inject({ method: "DELETE", url: `/api/scans/${file.id}` })).statusCode).toBe(204);
    expect(readdirSync(scanDir)).toEqual([]);
    expect((await app.inject({ method: "GET", url: `/api/scans/${file.id}/file` })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/api/scans/${file.id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/scans/not-a-uuid/file" })).statusCode).toBe(400);
    expect(
      db
        .select()
        .from(auditLog)
        .all()
        .map((r) => r.kind),
    ).toEqual(["scan", "print", "scan"]);
  });

  it("prunes before listing and on an hourly timer that stops when the app closes", async () => {
    let at = new Date("2026-12-14T10:00:00Z");
    const d = device({ pages: [pdfPage(1)] });
    const scanDir = mkdtempSync(join(tmpdir(), "scan-routes-"));
    const { app } = await makeApp({
      env,
      now: () => at,
      overrides: {
        scan: createScanClient(BASE, { fetch: d.fetch }),
        scanDir,
        print: createPrintClient(async () => ({ stdout: "", stderr: "", code: 0 })),
      },
    });
    const [file] = (await app.inject({ method: "POST", url: "/api/scan", payload: body })).json().scans;
    expect(readdirSync(scanDir)).toHaveLength(1);
    at = new Date(at.getTime() + RETENTION_MS + 1000);
    // Expired: neither the list nor a direct read or print can still see it.
    expect((await app.inject({ method: "GET", url: `/api/scans/${file.id}/file` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/scans" })).json().scans).toEqual([]);
    expect(readdirSync(scanDir)).toEqual([]);
    const cleared = vi.spyOn(globalThis, "clearInterval");
    await app.close();
    expect(cleared).toHaveBeenCalled();
    cleared.mockRestore();
  });

  it("runs the cleanup from the hourly timer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    try {
      let at = new Date("2026-12-14T10:00:00Z");
      const scanDir = mkdtempSync(join(tmpdir(), "scan-routes-"));
      const { app } = await makeApp({
        env,
        now: () => at,
        overrides: { scan: createScanClient(BASE, { fetch: device({ pages: [pdfPage(1)] }).fetch }), scanDir },
      });
      await app.inject({ method: "POST", url: "/api/scan", payload: body });
      expect(readdirSync(scanDir)).toHaveLength(1);
      at = new Date(at.getTime() + RETENTION_MS + 1000);
      await vi.advanceTimersByTimeAsync(3600_000);
      await vi.waitFor(() => expect(readdirSync(scanDir)).toEqual([]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers 503 for the copy when printing is not configured, 400 for bad settings, 409 for a scan in flight", async () => {
    const noPrint = await setup(device({ pages: [pdfPage(1)] }), { ...baseEnv, SCANNER_URL: BASE });
    const [file] = (await noPrint.app.inject({ method: "POST", url: "/api/scan", payload: body })).json().scans;
    expect(
      (await noPrint.app.inject({ method: "POST", url: `/api/scans/${file.id}/print`, payload: { copies: 1 } }))
        .statusCode,
    ).toBe(503);
    expect(
      (await noPrint.app.inject({ method: "POST", url: "/api/scan", payload: { ...body, resolution: 77 } })).statusCode,
    ).toBe(400);
    expect(
      (await noPrint.app.inject({ method: "POST", url: "/api/scan", payload: { ...body, source: "../x" } })).statusCode,
    ).toBe(400);

    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow = device({ pages: [pdfPage(1)] });
    const inner = slow.fetch;
    const { app } = await setup({
      calls: slow.calls,
      fetch: async (u, i) => (u.endsWith("/ScanJobs") ? (await gate, inner(u, i)) : inner(u, i)),
    });
    const first = app.inject({ method: "POST", url: "/api/scan", payload: body });
    await new Promise((r) => setTimeout(r, 50));
    expect((await app.inject({ method: "POST", url: "/api/scan", payload: body })).statusCode).toBe(409);
    expect((await app.inject({ method: "GET", url: "/api/scan" })).json().scanning).toBe(true);
    release();
    expect((await first).statusCode).toBe(201);
  });
});
