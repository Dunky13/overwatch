import { describe, expect, it } from "vitest";
import type { DaemonReport } from "@overwatch/protocol";
import { enrolHost } from "../src/integrations/daemons/hosts.ts";
import { makeApp } from "./helpers.ts";

const now = new Date("2026-12-18T12:00:00Z");
const report = (llmThreads: DaemonReport["llmThreads"]): DaemonReport => ({
  protocol: 1,
  sentAt: now.toISOString(),
  host: {
    hostname: "mbp",
    os: "macos",
    osVersion: "26",
    kernel: "25",
    arch: "aarch64",
    model: null,
    cpuCount: 12,
    memTotalBytes: 32e9,
    bootTime: "2026-12-01T00:00:00Z",
    daemonVersion: "0.1.4",
    roles: ["workstation"],
  },
  llmThreads,
});
const lane = {
  id: "t-1",
  title: "Overwatch hub",
  project: "/code/overwatch",
  provider: "claudeAgent",
  fork: false,
  spans: [
    { start: "2026-12-18T10:00:00.000Z", end: "2026-12-18T11:00:00.000Z", turns: 9, status: "completed" as const },
  ],
  subagents: {
    count: 3,
    spans: [
      { start: "2026-12-18T10:10:00.000Z", end: "2026-12-18T10:40:00.000Z", turns: 4, status: "failed" as const },
    ],
  },
};

describe("agent timeline in the threads API", () => {
  it("passes each host's timeline through, with the host and any read error", async () => {
    const { app, db } = await makeApp({ now: () => now });
    const post = async (name: string, threads: DaemonReport["llmThreads"]) => {
      const { token } = enrolHost(db, { name, roles: [], executor: false }, now);
      const res = await app.inject({
        method: "POST",
        url: "/api/daemon/v1/report",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        payload: { ...report(threads), host: { ...report(threads).host, hostname: name } },
      });
      expect(res.statusCode).toBeLessThan(300);
    };
    await post("mbp", {
      ok: true,
      t3codeRunning: true,
      recent: [],
      counts: [],
      timeline: { since: "2026-12-11T12:00:00.000Z", threads: [lane], skippedTurns: 2 },
    });
    await post("studio", { ok: true, t3codeRunning: true, recent: [], counts: [], timelineError: "no such table" });
    // A host without T3 Code (or an older daemon) contributes no timeline.
    await post("pi", { ok: true, t3codeRunning: false, recent: [], counts: [] });
    const body = (await app.inject({ method: "GET", url: "/api/threads" })).json();
    expect(body.timelines).toMatchObject([
      { hostName: "mbp", since: "2026-12-11T12:00:00.000Z", threads: [lane], skippedTurns: 2, error: null },
      { hostName: "studio", threads: [], error: "no such table" },
    ]);
    await app.close();
  });
});
