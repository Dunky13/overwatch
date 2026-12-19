import { describe, expect, it } from "vitest";
import type { DaemonReport, LlmTrace } from "@overwatch/protocol";
import { enrolHost } from "../src/integrations/daemons/hosts.ts";
import { pruneTraces, TRACE_RETENTION_MS } from "../src/traces.ts";
import { makeApp } from "./helpers.ts";

const now = new Date("2026-12-18T12:00:00Z");
const trace = (n: number, o: Partial<LlmTrace> = {}): LlmTrace => ({
  id: n.toString(16).padStart(16, "0"),
  at: new Date(now.getTime() - n * 60_000).toISOString(),
  source: "claude",
  session: "s1",
  project: "/code/overwatch",
  model: "claude-opus-5-5",
  inputTokens: 2,
  outputTokens: 100,
  cacheReadTokens: 5000,
  cacheWriteTokens: 0,
  tools: [],
  ...o,
});
const report = (traces: LlmTrace[], tracesDropped?: number, tracesRun = "run-1"): DaemonReport => ({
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
    roles: [],
  },
  llmUsage: { ok: true, windowDays: 35, days: [], traces, tracesRun, ...(tracesDropped ? { tracesDropped } : {}) },
});

async function setup() {
  const ctx = await makeApp({ now: () => now });
  const { token, hostId } = enrolHost(ctx.db, { name: "mbp", roles: [], executor: false }, now);
  const post = async (r: DaemonReport) => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/daemon/v1/report",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      payload: r,
    });
    expect(res.statusCode).toBeLessThan(300);
  };
  const get = async (q = "") => (await ctx.app.inject({ method: "GET", url: `/api/traces${q}` })).json();
  return { ...ctx, hostId, post, get };
}

describe("traces", () => {
  it("stores each request once however often the daemon resends it, and reports the pipeline", async () => {
    const { app, post, get } = await setup();
    await post(report([trace(1), trace(2, { tools: ["Bash"] })]));
    // A failed send makes the daemon resend the same records, with what arrived since; the response's later tool
    // call arrived meanwhile, so record 2 comes back with a longer tool list.
    await post(report([trace(1), trace(2, { tools: ["Bash", "Read"] }), trace(3)], 4));
    // A shorter list never replaces a longer one.
    await post(report([trace(2, { tools: [] })], 4));
    const body = await get();
    expect(body.traces.map((t: LlmTrace) => t.id)).toEqual([trace(1).id, trace(2).id, trace(3).id]);
    expect(body.traces[1].tools).toEqual(["Bash", "Read"]);
    // Dropped is cumulative per daemon run: the resent 4 is not counted twice.
    expect(body.pipeline).toMatchObject([
      { hostName: "mbp", capturing: true, lastBatch: 1, lastDropped: 4, droppedTotal: 4, count24h: 3, stored: 3 },
    ]);
    expect(body.models).toEqual(["claude-opus-5-5"]);
    expect(body.tools).toEqual(["Bash", "Read"]);
    // After a daemon restart its count starts again: all of it is new, even when it reaches the old run's count.
    await post(report([], 6, "run-2"));
    expect((await get()).pipeline[0]).toMatchObject({ lastBatch: 0, lastDropped: 6, droppedTotal: 10 });
    await app.close();
  });

  it("marks an idle host as capturing: an empty batch is still a report", async () => {
    const { app, post, get } = await setup();
    await post(report([]));
    expect((await get()).pipeline).toMatchObject([{ hostName: "mbp", capturing: true, lastBatch: 0, stored: 0 }]);
    await app.close();
  });

  it("filters by model, project and exact tool name, and pages to older requests", async () => {
    const { app, post, get } = await setup();
    await post(
      report([
        trace(1, { tools: ["mcp__t3-code__t3_background_wait"] }),
        // An underscore is a LIKE wildcard: this must not match the tool filter above.
        trace(2, { tools: ["mcpXXt3-code__t3_background_wait"] }),
        trace(3, { model: "gpt-5-codex", source: "codex", project: "/code/other" }),
        trace(4),
        // Same millisecond as 4: paging must neither skip nor repeat it.
        trace(5, { at: trace(4).at }),
        trace(6, { session: "s_2" }),
      ]),
    );
    const tool = await get(`?tool=${encodeURIComponent("mcp__t3-code__t3_background_wait")}`);
    expect(tool.traces.map((t: LlmTrace) => t.id)).toEqual([trace(1).id]);
    expect((await get("?model=gpt-5-codex")).traces).toHaveLength(1);
    expect((await get(`?project=${encodeURIComponent("/code/other")}`)).traces).toHaveLength(1);
    expect((await get("?session=s_2")).traces.map((t: LlmTrace) => t.id)).toEqual([trace(6).id]);
    // Search matches inside metadata; "_" is literal, not a wildcard.
    expect((await get("?q=s_2")).traces.map((t: LlmTrace) => t.id)).toEqual([trace(6).id]);
    expect((await get("?q=background")).traces.map((t: LlmTrace) => t.id)).toEqual([trace(1).id, trace(2).id]);
    expect((await get(`?q=${encodeURIComponent("/other")}`)).traces).toHaveLength(1);
    const seen: string[] = [];
    let page = await get("?limit=2");
    expect(page.pipeline).toHaveLength(1);
    for (;;) {
      seen.push(...page.traces.map((t: LlmTrace) => t.id));
      if (!page.nextBefore) break;
      page = await get(`?limit=2&before=${encodeURIComponent(page.nextBefore)}`);
      // Older pages leave out the first page's aggregates.
      expect(page.pipeline).toBeUndefined();
    }
    expect(seen.toSorted()).toEqual([1, 2, 3, 4, 5, 6].map((n) => trace(n).id));
    expect((await app.inject({ method: "GET", url: "/api/traces?before=2026-12-18T00:00:00Z" })).statusCode).toBe(400);
    await app.close();
  });

  it("forgets requests older than the retention", async () => {
    const { app, db, post, get } = await setup();
    await post(report([trace(1), trace(2)]));
    // The cutoff falls between the two: 90 s ago.
    pruneTraces(db, now.getTime() + TRACE_RETENTION_MS - 90_000);
    expect((await get()).traces).toHaveLength(1);
    await app.close();
  });
});
