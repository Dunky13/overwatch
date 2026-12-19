import { describe, expect, it } from "vitest";
import type { AttentionItem } from "@overwatch/protocol";
import { computeAttention } from "../src/attention.ts";
import { runAlerts, type AlertStatus } from "../src/alerts.ts";
import { openDb, migrateDb } from "../src/db/client.ts";
import { buildSnapshot, isThumbPath } from "../src/integrations/printer3d/index.ts";
import { errorMessage } from "../src/integrations/define.ts";
import { readSnapshot } from "../src/integrations/store.ts";
import type { FetchLike } from "../src/http.ts";
import { baseEnv, fakeFetch, makeApp, migrationsDir } from "./helpers.ts";

const now = new Date("2026-12-18T15:00:00Z");
const env = { ...baseEnv, PRUSALINK_URL: "http://prusa.test", PRUSALINK_API_KEY: "k3y" };
const status = (state: string, job = true) => ({
  ...(job ? { job: { id: 7, progress: 26, time_remaining: 4440, time_printing: 1800 } } : {}),
  printer: { state, temp_nozzle: 214.6, target_nozzle: 215, temp_bed: 59.9, target_bed: 60 },
});
const job = {
  id: 7,
  state: "PRINTING",
  progress: 26,
  time_remaining: 4440,
  time_printing: 1800,
  file: {
    name: "FRIEND~1.BGC",
    display_name: "friend-3-parts.bgcode",
    refs: { thumbnail: "/thumb/l/usb/FRIEND~1.BGC" },
  },
};

describe("3D printer snapshot", () => {
  it("maps PrusaLink status and job, keeping only preview paths it will proxy", () => {
    const s = buildSnapshot(status("PRINTING"), job, null, now);
    expect(s).toMatchObject({
      state: "printing",
      job: {
        id: 7,
        name: "friend-3-parts.bgcode",
        progress: 26,
        timePrintingSec: 1800,
        timeRemainingSec: 4440,
        thumbnail: "/thumb/l/usb/FRIEND~1.BGC",
      },
      temps: { nozzle: 214.6, nozzleTarget: 215, bed: 59.9, bedTarget: 60 },
      pausedSince: null,
      history: [],
    });
    const odd = buildSnapshot(
      status("PRINTING"),
      { ...job, file: { refs: { thumbnail: "http://evil/x.png" } } },
      null,
      now,
    );
    expect(odd.job?.thumbnail).toBeNull();
    expect(odd.job?.name).toBe("Job 7");
    expect(isThumbPath("/thumb/s/usb/../../api")).toBe(false);
  });

  it("remembers when a pause began and records each ended job once", () => {
    const later = (min: number) => new Date(now.getTime() + min * 60_000);
    const paused = buildSnapshot(status("PAUSED"), job, buildSnapshot(status("PRINTING"), job, null, now), later(1));
    const stillPaused = buildSnapshot(status("PAUSED"), job, paused, later(5));
    expect(stillPaused.pausedSince).toBe(later(1).toISOString());
    const done = buildSnapshot(status("FINISHED"), job, stillPaused, later(60));
    const again = buildSnapshot(status("FINISHED"), job, done, later(61));
    expect(again.history).toEqual([
      { id: 7, name: "friend-3-parts.bgcode", result: "finished", endedAt: later(60).toISOString(), durationSec: 1800 },
    ]);
    expect(again.pausedSince).toBeNull();
  });

  it("polls status and job with the API key, and treats an empty job as none", async () => {
    const f = fakeFetch((c) => (c.url.endsWith("/api/v1/status") ? { body: status("IDLE", false) } : { body: null }));
    const { runtimes, db } = await makeApp({ env, fetch: f.fn, now: () => now });
    await runtimes.find((r) => r.id === "printer3d")?.poll();
    const snap = readSnapshot(db, "printer3d");
    expect(snap?.id === "printer3d" && snap.data).toMatchObject({
      state: "idle",
      job: null,
      lastSeen: now.toISOString(),
    });
    expect(f.calls.map((c) => c.url)).toEqual(["http://prusa.test/api/v1/status"]);
  });

  it("is not configured without both settings, and names what is missing", async () => {
    const { runtimes } = await makeApp({ env: { ...baseEnv, PRUSALINK_URL: "http://prusa.test" } });
    expect(runtimes.find((r) => r.id === "printer3d")).toMatchObject({
      configured: false,
      reason: "missing PRUSALINK_API_KEY",
    });
  });
});

describe("3D printer history", () => {
  const at = (min: number) => new Date(now.getTime() + min * 60_000);
  const printing = (progress: number, id = 7) =>
    buildSnapshot(status("PRINTING"), { ...job, id, progress }, null, at(0));

  it("records a job whose end was never seen, inferring how it ended", () => {
    // FINISHED came and went between two polls: the job is simply gone.
    const done = buildSnapshot(status("IDLE", false), null, printing(99.8), at(1));
    expect(done.history).toMatchObject([{ id: 7, result: "finished" }]);
    // The printer was off at the end and came back idle mid-way: not finished.
    const cut = buildSnapshot(status("IDLE", false), null, printing(60), at(90));
    // Ended when last seen running, not when the printer came back.
    expect(cut.history).toMatchObject([{ id: 7, result: "stopped", endedAt: at(0).toISOString() }]);
  });

  it("records an idle printer with a finished job once, however many polls see it", () => {
    let s = printing(100);
    for (let m = 1; m <= 3; m++) s = buildSnapshot(status("IDLE"), { ...job, state: "FINISHED" }, s, at(m));
    expect(s.history.map((h) => [h.id, h.endedAt])).toEqual([[7, at(1).toISOString()]]);
  });

  it("prefers the job's own state, and records a job id the firmware reuses", () => {
    const viaJob = buildSnapshot(status("IDLE"), { ...job, state: "FINISHED" }, printing(100), at(1));
    expect(viaJob.history).toMatchObject([{ id: 7, result: "finished" }]);
    const reused = buildSnapshot(
      status("FINISHED"),
      job,
      buildSnapshot(status("PRINTING"), job, viaJob, at(60)),
      at(120),
    );
    expect(reused.history.map((h) => [h.id, h.endedAt])).toEqual([
      [7, at(120).toISOString()],
      [7, at(1).toISOString()],
    ]);
  });
});

describe("3D printer attention and alerts", () => {
  const items = (state: string, pausedMin = 0, reachable = true, error = "fetch failed (ETIMEDOUT)") => {
    const s = buildSnapshot(status(state), job, null, new Date(now.getTime() - pausedMin * 60_000));
    return computeAttention({
      now,
      hosts: [],
      snapshots: [{ id: "printer3d", data: s }],
      statuses: [
        {
          id: "printer3d",
          name: "3D printer",
          status: reachable ? "ok" : "error",
          pollIntervalSec: 30,
          lastPollAt: now.toISOString(),
          lastError: reachable ? null : error,
          reason: null,
        },
      ],
      guestsRunningYesterday: new Set(),
    }).filter((i) => i.kind.startsWith("printer3d") || i.kind === "integration-error");
  };

  it("flags errors, long pauses and finished prints", () => {
    expect(items("ERROR").map((i) => [i.kind, i.severity])).toEqual([["printer3d-attention", "critical"]]);
    expect(items("PAUSED", 5)).toEqual([]);
    expect(items("PAUSED", 12)).toMatchObject([
      { kind: "printer3d-paused", detail: expect.stringContaining("paused for 12 min") },
    ]);
    expect(items("FINISHED")).toMatchObject([
      {
        id: `printer3d-finished:7:${now.toISOString()}`,
        severity: "info",
        title: "3D print finished: friend-3-parts.bgcode",
        detail: expect.stringContaining("Printed in 30 min"),
      },
    ]);
    expect(items("PRINTING")).toEqual([]);
  });

  it("says nothing about a printer that is simply off, but does about a refused key", () => {
    expect(items("ERROR", 0, false)).toEqual([]);
    expect(items("PAUSED", 30, false)).toEqual([]);
    expect(items("PRINTING", 0, false, "fetch failed (ECONNREFUSED)")).toEqual([]);
    expect(items("PRINTING", 0, false, "fetch failed (UND_ERR_SOCKET)")).toEqual([]);
    // A name that does not resolve or a bad certificate is a setup problem, not a printer that is off.
    expect(items("PRINTING", 0, false, "fetch failed (ENOTFOUND)").map((i) => i.kind)).toEqual(["integration-error"]);
    expect(items("PRINTING", 0, false, "fetch failed (DEPTH_ZERO_SELF_SIGNED_CERT)").map((i) => i.kind)).toEqual([
      "integration-error",
    ]);
    const refused = computeAttention({
      now,
      hosts: [],
      snapshots: [],
      statuses: [
        {
          id: "printer3d",
          name: "3D printer",
          status: "error",
          pollIntervalSec: 30,
          lastPollAt: now.toISOString(),
          lastError: "GET /api/v1/status -> HTTP 401: Unauthorized",
          reason: null,
        },
      ],
      guestsRunningYesterday: new Set(),
    });
    expect(refused.map((i) => i.kind)).toEqual(["integration-error"]);
    // A reply that no longer parses (firmware update) is a fault too, not "off".
    const broken = computeAttention({
      now,
      hosts: [],
      snapshots: [],
      statuses: [
        {
          id: "printer3d",
          name: "3D printer",
          status: "error",
          pollIntervalSec: 30,
          lastPollAt: now.toISOString(),
          lastError: "Invalid input: expected string, received undefined at printer.state",
          reason: null,
        },
      ],
      guestsRunningYesterday: new Set(),
    });
    expect(broken.map((i) => i.kind)).toEqual(["integration-error"]);
  });

  it("pushes a finished print to the phone although it is only info", async () => {
    const { db } = openDb(":memory:");
    migrateDb(db, migrationsDir);
    const sent: string[] = [];
    const alertStatus: AlertStatus = { lastSentAt: null, lastError: null, lastErrorAt: null, lastRunAt: null };
    const finished: AttentionItem = items("FINISHED")[0] ?? {
      id: "x",
      severity: "info",
      kind: "x",
      title: "",
      detail: "",
      source: { type: "integration", id: "x", href: "/" },
    };
    const cycle = (min: number) =>
      runAlerts({
        db,
        now: new Date(now.getTime() + min * 60_000),
        items: [finished],
        minSeverity: "warn",
        publicUrl: "https://o.test",
        status: alertStatus,
        send: async (n) => {
          sent.push(n.title);
        },
      });
    await cycle(0);
    await cycle(4);
    expect(sent).toEqual(["3D print finished: friend-3-parts.bgcode"]);
  });
});

describe("3D printer preview route", () => {
  const png =
    (type = "image/png", ok = true): FetchLike =>
    async () => ({
      ok,
      status: ok ? 200 : 404,
      headers: { get: (h: string) => (h === "content-type" ? type : null) },
      text: async () => "",
      arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
    });

  it("proxies only PrusaLink preview paths, only images, with the hub's key", async () => {
    const seen: { url: string; key: string | undefined }[] = [];
    const fetch: FetchLike = async (url, init) => {
      seen.push({ url, key: init.headers["x-api-key"] });
      expect(init.redirect).toBe("manual");
      return png()(url, init);
    };
    const { app } = await makeApp({ env, fetch });
    const ok = await app.inject({ method: "GET", url: "/api/printer3d/thumbnail?path=/thumb/l/usb/A.BGC" });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toBe("image/png");
    expect(seen).toEqual([{ url: "http://prusa.test/thumb/l/usb/A.BGC", key: "k3y" }]);
    for (const bad of [
      "/api/v1/status",
      "/thumb/s/%2e%2e/%2e%2e/api/v1/status",
      "/thumb/s/x/..%5C..%5Capi",
      "/thumb/s/a%00.png",
    ])
      expect(
        (await app.inject({ method: "GET", url: `/api/printer3d/thumbnail?path=${encodeURIComponent(bad)}` }))
          .statusCode,
      ).toBe(400);
    expect(seen).toHaveLength(1);
    await app.close();
    const html = await makeApp({ env, fetch: png("text/html") });
    expect(
      (await html.app.inject({ method: "GET", url: "/api/printer3d/thumbnail?path=/thumb/s/a.bgc" })).statusCode,
    ).toBe(502);
    await html.app.close();
    const thrown = await makeApp({
      env,
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(
      (await thrown.app.inject({ method: "GET", url: "/api/printer3d/thumbnail?path=/thumb/s/a.bgc" })).statusCode,
    ).toBe(502);
    await thrown.app.close();
    const huge = await makeApp({
      env,
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: {
          get: (h: string) => (h === "content-type" ? "image/png" : h === "content-length" ? String(3e6) : null),
        },
        text: async () => "",
        arrayBuffer: async () => new ArrayBuffer(3e6),
      }),
    });
    expect(
      (await huge.app.inject({ method: "GET", url: "/api/printer3d/thumbnail?path=/thumb/s/a.bgc" })).statusCode,
    ).toBe(502);
    await huge.app.close();
    const off = await makeApp();
    expect(
      (await off.app.inject({ method: "GET", url: "/api/printer3d/thumbnail?path=/thumb/s/a.bgc" })).statusCode,
    ).toBe(404);
    await off.app.close();
  });
});

describe("integration error messages", () => {
  it("name the network cause undici hides behind fetch failed", () => {
    expect(
      errorMessage(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ENOTFOUND" }) })),
    ).toBe("fetch failed (ENOTFOUND)");
    expect(errorMessage(new Error("HTTP 401"))).toBe("HTTP 401");
    expect(errorMessage("plain")).toBe("plain");
  });
});
