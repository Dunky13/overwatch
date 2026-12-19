import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { auditLog } from "../src/db/schema.ts";
import {
  createPrintClient,
  parseDevice,
  parseOptions,
  parseJobDetails,
  parseQueue,
  parseQueueState,
  parseRequestId,
  type Runner,
} from "../src/print.ts";
import { baseEnv, makeApp } from "./helpers.ts";

const LPOPTIONS = readFileSync(new URL("./fixtures/printer/lpoptions.txt", import.meta.url), "utf8");

// Captured from CUPS 2.4.10 (Debian 13, LANG=C) with an IPP Everywhere queue whose printer was switched off.
const PRINTING_OFF = `printer hp now printing hp-4.  enabled since Mon Dec 14 18:12:23 2026
\tThe printer may not exist or is unavailable at this time.
\tForm mounted:
\tContent types: any
\tPrinter types: unknown
\tDescription: hp
\tAlerts: none
\tLocation: 
\tConnection: direct
\tOn fault: no alert
\tAfter fault: continue
\tUsers allowed:
\t\t(all)
\tForms allowed:
\t\t(none)
\tBanner required
\tCharset sets:
\t\t(none)
\tDefault pitch:
\tDefault page size:
\tDefault port settings:
`;
const IDLE = `printer hp is idle.  enabled since Mon Dec 14 18:13:14 2026
\tIdle.
\tAlerts: none
`;
const DISABLED = `printer hp disabled since Mon 14 Dec 2026 10:02:11 AM CET -
\tPaused
\tAlerts: paused
`;
const LPQ_WAITING = `hp is ready and printing
Rank    Owner   Job     File(s)                         Total Size
active  overwat 4       Report Q4 (final).pdf           1024 bytes
1st     overwat 5       IMG_0042.jpg                    30720 bytes
`;
// hp-5's file could not be converted: CUPS keeps it queued with job-completed-with-errors.
const JOBS_DETAIL = `hp-4                    overwatch         1024   Mon Dec 14 18:16:03 2026
\tStatus: The printer may not exist or is unavailable at this time.
\tAlerts: job-printing
\tqueued for hp
hp-5                    overwatch        30720   Mon Dec 14 18:16:03 2026
\tStatus: loadFilename failed: /var/spool/cups/d00005-001: root of pages tree has no /Kids array
\tAlerts: job-completed-with-errors
\tqueued for hp
`;
const OFF_STATUS = "The printer may not exist or is unavailable at this time.";
const FAILED_STATUS = "loadFilename failed: /var/spool/cups/d00005-001: root of pages tree has no /Kids array";

describe("CUPS parsers", () => {
  it("reads a printing queue whose printer is off: state reasons and the active job", () => {
    expect(parseQueueState(PRINTING_OFF)).toEqual({ state: "printing", reasons: [] });
    expect(parseQueue(LPQ_WAITING)).toEqual([
      { rank: "active", owner: "overwat", id: 4, title: "Report Q4 (final).pdf", sizeBytes: 1024 },
      { rank: "1st", owner: "overwat", id: 5, title: "IMG_0042.jpg", sizeBytes: 30720 },
    ]);
    expect(parseJobDetails(JOBS_DETAIL)).toEqual(
      new Map([
        [4, { status: OFF_STATUS, failed: false }],
        [5, { status: FAILED_STATUS, failed: true }],
      ]),
    );
    expect(parseJobDetails("")).toEqual(new Map());
  });
  it("reads idle and disabled queues", () => {
    expect(parseQueueState(IDLE)).toEqual({ state: "idle", reasons: [] });
    expect(parseQueueState(DISABLED)).toEqual({ state: "stopped", reasons: ["Paused", "paused"] });
    expect(parseQueue("hp is ready\nno entries\n")).toEqual([]);
    expect(() => parseQueueState('lpstat: Invalid destination name in list "x".')).toThrow();
  });
  it("derives host and port from the device URI", () => {
    expect(parseDevice("device for hp: ipp://10.100.1.50/ipp/print\n")).toEqual({ host: "10.100.1.50", port: 631 });
    expect(parseDevice("device for hp: ipps://printer.lan:8631/ipp/print")).toEqual({
      host: "printer.lan",
      port: 8631,
    });
    expect(parseDevice("device for hp: ipp://[fd00::5]/ipp/print")).toEqual({ host: "fd00::5", port: 631 });
    expect(parseDevice("device for hp: usb://HP/LaserJet")).toBeNull();
    expect(parseDevice("garbage")).toBeNull();
  });
  it("parses the lp request id", () => {
    expect(parseRequestId("request id is hp-12 (1 file(s))\n")).toBe(12);
    expect(parseRequestId("nope")).toBeNull();
  });
});

type Call = { cmd: string; args: string[] };
function fakeRunner(extra?: (call: Call) => void) {
  const calls: Call[] = [];
  const run: Runner = async (cmd, args) => {
    calls.push({ cmd, args });
    extra?.({ cmd, args });
    const ok = (stdout: string) => ({ stdout, stderr: "", code: 0 });
    if (cmd === "lpstat" && args[1] === "-p") return ok(PRINTING_OFF);
    if (cmd === "lpstat" && args[1] === "-o") return ok(JOBS_DETAIL);
    if (cmd === "lpstat") return ok("device for hp: ipp://10.100.1.50/ipp/print\n");
    if (cmd === "lpq") return ok(LPQ_WAITING);
    if (cmd === "lpoptions") return ok(LPOPTIONS);
    if (cmd === "lp") return ok("request id is hp-12 (1 file(s))\n");
    return ok("");
  };
  return { calls, run };
}

const withHp = { ...baseEnv, PRINT_QUEUE: "hp" };
async function setup(env: Record<string, string> = withHp, extra?: (call: Call) => void) {
  const f = fakeRunner(extra);
  const probes: [string, number][] = [];
  const print = createPrintClient(f.run, async (h, p) => (probes.push([h, p]), false));
  const ctx = await makeApp({ env, overrides: { print } });
  return { ...ctx, ...f, probes };
}
const pdf = Buffer.from("%PDF-1.7\nhello");
const post = (
  app: Awaited<ReturnType<typeof setup>>["app"],
  opts: { type?: string; body?: Buffer; title?: string | null; query?: string },
) =>
  app.inject({
    method: "POST",
    url: `/api/print${opts.query ?? ""}`,
    headers: {
      "content-type": opts.type ?? "application/pdf",
      ...(opts.title === null ? {} : { "x-print-title": opts.title ?? encodeURIComponent("my report.pdf") }),
    },
    body: opts.body ?? pdf,
  });

describe("print routes", () => {
  it("reports not configured without PRINT_QUEUE", async () => {
    const { app } = await setup(baseEnv);
    const status = await app.inject({ method: "GET", url: "/api/print" });
    expect(status.statusCode).toBe(200);
    expect(status.json().configured).toBe(false);
    expect((await post(app, {})).statusCode).toBe(503);
    expect((await app.inject({ method: "DELETE", url: "/api/print/jobs/12" })).statusCode).toBe(503);
  });

  it("returns queue status with the printer off and a waiting job", async () => {
    const { app, calls, probes } = await setup();
    const res = await app.inject({ method: "GET", url: "/api/print" });
    expect(res.json()).toEqual({
      configured: true,
      queue: "hp",
      printerOn: false,
      state: "printing",
      reasons: [],
      jobs: [
        {
          id: 4,
          title: "Report Q4 (final).pdf",
          sizeBytes: 1024,
          owner: "overwat",
          rank: "active",
          status: OFF_STATUS,
          failed: false,
        },
        {
          id: 5,
          title: "IMG_0042.jpg",
          sizeBytes: 30720,
          owner: "overwat",
          rank: "1st",
          status: FAILED_STATUS,
          failed: true,
        },
      ],
    });
    expect(probes).toEqual([["10.100.1.50", 631]]);
    expect(calls.map((c) => [c.cmd, ...c.args])).toEqual([
      ["lpstat", "-l", "-p", "hp"],
      ["lpstat", "-v", "hp"],
      ["lpq", "-P", "hp"],
      ["lpstat", "-l", "-o", "hp"],
    ]);
  });

  it("answers 502 when lpstat fails", async () => {
    const print = createPrintClient(async () => ({ stdout: "", stderr: "lpstat: Bad destination", code: 1 }));
    const { app } = await makeApp({ env: withHp, overrides: { print } });
    const res = await app.inject({ method: "GET", url: "/api/print" });
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toMatch(/Bad destination/);
  });

  it("rejects bad content types, magic mismatches, missing titles, empty bodies and bad copies", async () => {
    const { app, calls } = await setup();
    expect((await post(app, { type: "application/zip" })).statusCode).toBe(415);
    expect((await post(app, { type: "application/json", body: Buffer.from("{}") })).statusCode).toBe(415);
    expect((await post(app, { body: Buffer.from("GIF89a") })).statusCode).toBe(415);
    expect((await post(app, { type: "image/png", body: pdf })).statusCode).toBe(415);
    expect((await post(app, { type: "text/plain", body: Buffer.from([0x61, 0, 0x62]) })).statusCode).toBe(415);
    expect((await post(app, { title: null })).statusCode).toBe(400);
    expect((await post(app, { title: "%00%01" })).statusCode).toBe(400);
    expect((await post(app, { title: "a".repeat(201) })).statusCode).toBe(400);
    expect((await post(app, { body: Buffer.alloc(0) })).statusCode).toBe(400);
    expect((await post(app, { query: "?copies=0" })).statusCode).toBe(400);
    expect((await post(app, { query: "?copies=100" })).statusCode).toBe(400);
    for (const q of [
      "pageRanges=1-3;rm",
      "pageRanges=a",
      "pageRanges=0",
      "pageRanges=0-3",
      "pageRanges=5-2",
      "pageRanges=1-3,9-4",
      // Rejected by CUPS 2.4.10 lp: parts must strictly ascend without overlap.
      "pageRanges=3-5,1-2",
      "pageRanges=1-3,2-4",
      "pageRanges=5,5",
      `pageRanges=${"1,".repeat(60)}1`,
      "numberUp=3",
      "pageSet=none",
      "outputOrder=sideways",
      "printScaling=zoom",
    ])
      expect((await post(app, { query: `?${q}` })).statusCode, q).toBe(400);
    expect(calls).toEqual([]);
  });

  it("submits with exact lp args, audits, and removes the temp dir", async () => {
    let seen: { file: string; mode: number } = { file: "", mode: 0 };
    const { app, calls, db } = await setup(withHp, (c) => {
      if (c.cmd === "lp") {
        const file = c.args.at(-1) ?? "";
        seen = { file, mode: statSync(file).mode & 0o777 };
      }
    });
    const res = await post(app, {
      query:
        "?copies=3&orientation=landscape&color=monochrome&sides=two-sided-long-edge&pageRanges=1-3,5&numberUp=4&pageSet=odd&outputOrder=reverse&printScaling=fill&ppd.PageSize=4x6.Borderless&ppd.MediaType=PhotographicGlossy",
      title: encodeURIComponent("my report\u0007.pdf"),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ jobId: 12 });
    const call = calls.find((c) => c.cmd === "lp");
    expect(call?.args.slice(0, -1)).toEqual([
      "-d",
      "hp",
      "-n",
      "3",
      "-t",
      "my report.pdf",
      "-o",
      "orientation-requested=4",
      "-o",
      "print-color-mode=monochrome",
      "-o",
      "sides=two-sided-long-edge",
      "-o",
      "page-ranges=1-3,5",
      "-o",
      "number-up=4",
      "-o",
      "page-set=odd",
      "-o",
      "outputorder=reverse",
      "-o",
      "print-scaling=fill",
      "-o",
      "PageSize=4x6.Borderless",
      "-o",
      "MediaType=PhotographicGlossy",
      "--",
    ]);
    expect(seen).toMatchObject({ mode: 0o600 });
    expect(existsSync(dirname(seen.file))).toBe(false);
    const rows = db.select().from(auditLog).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "print" });
    expect(JSON.parse(rows[0]?.payload ?? "")).toMatchObject({
      title: "my report.pdf",
      bytes: pdf.length,
      settings: expect.objectContaining({
        copies: 3,
        orientation: "landscape",
        color: "monochrome",
        sides: "two-sided-long-edge",
        numberUp: 4,
        ppd: { PageSize: "4x6.Borderless", MediaType: "PhotographicGlossy" },
      }),
    });
  });

  it("passes only sides for default settings, portrait as 3, and rejects unknown settings", async () => {
    const { app, calls } = await setup();
    expect((await post(app, {})).statusCode).toBe(201);
    expect((await post(app, { query: "?orientation=portrait&color=color" })).statusCode).toBe(201);
    const lp = calls.filter((c) => c.cmd === "lp").map((c) => c.args.slice(6, -2));
    expect(lp[0]).toEqual(["-o", "sides=one-sided"]);
    expect(lp[1]).toEqual(["-o", "orientation-requested=3", "-o", "print-color-mode=color", "-o", "sides=one-sided"]);
    expect((await post(app, { query: "?orientation=sideways" })).statusCode).toBe(400);
    expect((await post(app, { query: "?sides=three" })).statusCode).toBe(400);
  });

  it("accepts text/plain and removes the temp dir when lp fails", async () => {
    let file = "";
    const print = createPrintClient(async (cmd, args) => {
      file = args.at(-1) ?? "";
      return { stdout: "", stderr: "lp: boom", code: 1 };
    });
    const { app } = await makeApp({ env: withHp, overrides: { print } });
    const res = await post(app, { type: "text/plain; charset=utf-8", body: Buffer.from("hello") });
    expect(res.statusCode).toBe(502);
    expect(existsSync(dirname(file))).toBe(false);
  });

  it("cancels a job by queue-id and audits it", async () => {
    const { app, calls, db } = await setup();
    const res = await app.inject({ method: "DELETE", url: "/api/print/jobs/12" });
    expect(res.statusCode).toBe(204);
    expect(calls).toEqual([{ cmd: "cancel", args: ["hp-12"] }]);
    expect(db.select().from(auditLog).all()).toHaveLength(1);
    expect((await app.inject({ method: "DELETE", url: "/api/print/jobs/12;x" })).statusCode).toBe(400);
  });

  it("maps cancel failures: missing job 404, finished job 409, anything else 502", async () => {
    const fail = (stderr: string) =>
      makeApp({
        env: withHp,
        overrides: { print: createPrintClient(async () => ({ stdout: "", stderr, code: 1 })) },
      }).then(({ app }) => app.inject({ method: "DELETE", url: "/api/print/jobs/999" }));
    const missing = await fail("cancel: cancel-job failed: Job #999 does not exist.\n");
    expect(missing.statusCode).toBe(404);
    expect(missing.json().message).toMatch(/does not exist/);
    expect((await fail("cancel: cancel-job failed: Job #6 is already completed - can't cancel.\n")).statusCode).toBe(
      409,
    );
    expect((await fail("cancel: Unable to connect to server")).statusCode).toBe(502);
  });

  it("accepts valid page ranges and drops unknown query keys before lp and the audit log", async () => {
    const { app, calls, db } = await setup();
    const res = await post(app, { query: "?pageRanges=1,3-5,7-7&junk=1&-o=evil" });
    expect(res.statusCode).toBe(201);
    const args = calls.find((c) => c.cmd === "lp")?.args.join(" ") ?? "";
    expect(args).toContain("page-ranges=1,3-5,7-7");
    expect(args).not.toMatch(/junk|evil/);
    expect(JSON.stringify(db.select().from(auditLog).all())).not.toMatch(/junk|evil/);
  });

  it("parses the real lpoptions output", () => {
    const o = parseOptions(LPOPTIONS);
    expect(o.map((x) => x.key)).toEqual([
      "PageSize",
      "InputSlot",
      "MediaType",
      "cupsPrintQuality",
      "ColorModel",
      "Duplex",
      "OutputBin",
    ]);
    expect(o[0]).toMatchObject({ key: "PageSize", label: "Media Size", default: "A4" });
    expect(o[0]?.choices).toContain("4x6.Borderless");
    expect(o[0]?.choices).not.toContain("Custom.WIDTHxHEIGHT");
    expect(o[1]).toEqual({
      key: "InputSlot",
      label: "Media Source",
      choices: ["Main", "Photo", "Auto"],
      default: "Main",
    });
    expect(o[3]).toMatchObject({ key: "cupsPrintQuality", default: "Normal", choices: ["Draft", "Normal", "High"] });
  });

  it("serves the options and caches them for 10 minutes", async () => {
    let t = 1_000_000;
    const f = fakeRunner();
    const print = createPrintClient(
      f.run,
      async () => true,
      () => t,
    );
    const { app } = await makeApp({ env: withHp, overrides: { print } });
    const res = await app.inject({ method: "GET", url: "/api/print/options" });
    expect(res.statusCode).toBe(200);
    expect(res.json().options[0].key).toBe("PageSize");
    await app.inject({ method: "GET", url: "/api/print/options" });
    expect(f.calls.filter((c) => c.cmd === "lpoptions")).toEqual([{ cmd: "lpoptions", args: ["-p", "hp", "-l"] }]);
    t += 10 * 60_000 + 1;
    await app.inject({ method: "GET", url: "/api/print/options" });
    expect(f.calls.filter((c) => c.cmd === "lpoptions")).toHaveLength(2);
    expect((await (await setup(baseEnv)).app.inject({ method: "GET", url: "/api/print/options" })).statusCode).toBe(
      503,
    );
  });

  it("rejects unknown PPD keys and choices with 400 before calling lp", async () => {
    const { app, calls } = await setup();
    for (const q of [
      "ppd.Nope=A4",
      "ppd.PageSize=Tabloid",
      "ppd.PageSize=A4&ppd.PageSize=A5",
      "ppd.PageSize=A4;x",
      "ppd.Custom=WIDTHxHEIGHT",
    ]) {
      expect((await post(app, { query: `?${q}` })).statusCode, q).toBe(400);
    }
    expect(calls.some((c) => c.cmd === "lp")).toBe(false);
    expect((await post(app, { query: "?ppd.PageSize=A4&ppd.cupsPrintQuality=High" })).statusCode).toBe(201);
  });
});
