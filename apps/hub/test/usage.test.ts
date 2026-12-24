import { describe, expect, it } from "vitest";
import { UsageResponse, ActivityList } from "@overwatch/protocol";
import { recentActivity, threadHref } from "../src/activity.ts";
import { enrolHost } from "../src/integrations/daemons/hosts.ts";
import { costOf, normalizeModel, priceFor } from "../src/pricing.ts";
import { computeUsage, type UsageRow } from "../src/usage.ts";
import { makeApp } from "./helpers.ts";

const json = { "content-type": "application/json" };
const row = (o: Partial<UsageRow>): UsageRow => ({
  hostId: "h1",
  hostName: "mbp",
  date: "2026-12-14",
  source: "claude",
  model: "claude-opus-5-5",
  project: "/code/a",
  input: 1_000_000,
  output: 100_000,
  cacheRead: 0,
  cacheWrite: 0,
  sessions: 2,
  ...o,
});
const base = { range: "7d", groupBy: "model", metric: "tokens", today: "2026-12-14" } as const;

describe("pricing", () => {
  it("normalises ids and prices known models; unknown is null", () => {
    expect(normalizeModel("claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4-5");
    expect(normalizeModel("anthropic.claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(normalizeModel("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
    expect(priceFor("claude-opus-5")?.input).toBe(5); // not confused with claude-opus-5-5 ($4)
    expect(priceFor("claude-opus-5-5-20261101")?.input).toBe(4);
    // 1M input @ $4 + 100k output @ $20 + 1M cache read @ $0.20 + 1M cache write @ $5
    expect(costOf("claude-opus-5-5", { input: 1e6, output: 1e5, cacheRead: 1e6, cacheWrite: 1e6 })).toBeCloseTo(
      4 + 2 + 0.2 + 5,
    );
    expect(costOf("gpt-5-codex", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })).toBeNull();
    expect(costOf("claude-sonnet-4-5", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  });
});

describe("usage math", () => {
  it("computes KPIs with previous-period deltas and marks the partial day", () => {
    const rows = [
      row({ date: "2026-12-14" }), // today (partial)
      row({ date: "2026-12-10", input: 1_000_000, output: 0, sessions: 1 }),
      row({ date: "2026-12-05", input: 500_000, output: 0, sessions: 1 }), // previous 7d: 12-01..12-07
      row({ date: "2026-11-20", input: 9_000_000 }), // outside both
    ];
    const u = UsageResponse.parse(computeUsage(rows, base));
    expect([u.from, u.to, u.previousFrom, u.previousTo]).toEqual([
      "2026-12-08",
      "2026-12-14",
      "2026-12-01",
      "2026-12-07",
    ]);
    expect(u.kpis.tokens).toEqual({ value: 2_100_000, previous: 500_000, deltaPct: 320 });
    expect(u.kpis.sessions.value).toBe(3);
    expect(u.kpis.cost.value).toBeCloseTo(4 + 2 + 4); // two opus-5-5 days: (1M in + 100k out) and (1M in)
    expect(u.days).toHaveLength(7);
    expect(u.days.filter((d) => d.partial).map((d) => d.date)).toEqual(["2026-12-14"]);
    expect(u.days.find((d) => d.date === "2026-12-10")?.total).toBe(1_000_000);
  });

  it("null delta when the previous period is empty; today range is a single day", () => {
    const u = computeUsage([row({})], { ...base, range: "today" });
    expect(u.kpis.tokens.deltaPct).toBeNull();
    expect(u.days).toHaveLength(1);
    expect(computeUsage([row({ date: "2026-12-13" })], { ...base, range: "today" }).kpis.tokens.previous).toBe(
      1_100_000,
    );
  });

  it("groups by host, model, project and source, with an Other bucket and shares", () => {
    const rows = [
      row({ hostId: "h1", hostName: "mbp", model: "claude-opus-5-5", project: "/code/a", source: "claude" }),
      row({
        hostId: "h2",
        hostName: "vega",
        model: "claude-sonnet-5-5",
        project: "",
        source: "codex",
        input: 3_300_000,
        output: 0,
      }),
    ];
    const by = (g: "host" | "model" | "project" | "source") => computeUsage(rows, { ...base, groupBy: g });
    expect(
      by("host")
        .groups.map((g) => g.label)
        .toSorted(),
    ).toEqual(["mbp", "vega"]);
    expect(
      by("source")
        .groups.map((g) => g.key)
        .toSorted(),
    ).toEqual(["claude", "codex"]);
    const proj = by("project");
    expect(proj.groups.map((g) => g.label).toSorted()).toEqual(["(no project)", "a"]);
    expect(proj.projects[0]).toMatchObject({ label: "(no project)", share: 0.75 });
    expect(proj.models.reduce((a, m) => a + m.share, 0)).toBeCloseTo(1);
    const many = Array.from({ length: 10 }, (_, i) =>
      row({ model: `claude-opus-4-${i}`, input: 1000 * (i + 1), output: 0 }),
    );
    const g = computeUsage(many, base);
    expect(g.groups).toHaveLength(8);
    expect(g.groups.at(-1)).toEqual({ key: "other", label: "Other" });
    expect(g.days.at(-1)?.values.at(-1)?.value).toBe(1000 + 2000 + 3000);
  });

  it("costs unknown models as zero and lists them", () => {
    const u = computeUsage([row({}), row({ model: "gpt-5-codex", source: "codex", input: 700_000, output: 0 })], {
      ...base,
      metric: "cost",
    });
    expect(u.kpis.cost.value).toBeCloseTo(6);
    expect(u.unknownModels).toEqual([{ model: "gpt-5-codex", source: "codex", tokens: 700_000 }]);
    expect(u.days.at(-1)?.total).toBeCloseTo(6);
    expect(u.kpis.tokens.value).toBe(1_800_000);
  });
});

describe("usage ingest", () => {
  const today = new Date().toLocaleDateString("en-CA");
  const report = (inputTokens: number) => ({
    protocol: 1,
    sentAt: "2026-12-14T10:00:00Z",
    host: {
      hostname: "mbp",
      os: "macos",
      osVersion: "27",
      kernel: "",
      arch: "aarch64",
      model: null,
      cpuCount: 1,
      memTotalBytes: 1,
      bootTime: "2026-12-01T00:00:00Z",
      daemonVersion: "0.1.0",
      roles: [],
    },
    llmUsage: {
      ok: true,
      windowDays: 35,
      days: [
        {
          date: today,
          source: "claude",
          model: "claude-opus-5-5",
          project: null,
          inputTokens,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          sessions: 1,
        },
      ],
    },
  });

  it("upserts idempotently, keeps one row per key, and serves /api/usage", async () => {
    const { app, db, sqlite } = await makeApp();
    const { token } = enrolHost(db, { name: "mbp", roles: [], executor: false }, new Date());
    const post = (n: number) =>
      app.inject({
        method: "POST",
        url: "/api/daemon/v1/report",
        headers: { ...json, authorization: `Bearer ${token}` },
        payload: report(n),
      });
    expect((await post(100)).statusCode).toBe(200);
    expect((await post(100)).statusCode).toBe(200);
    expect(sqlite.prepare("select count(*) c from llm_usage_daily").get()).toEqual({ c: 1 });
    expect((await post(250)).statusCode).toBe(200); // a later report replaces the day
    const u = UsageResponse.parse(
      (await app.inject({ method: "GET", url: "/api/usage?range=7d&groupBy=host" })).json(),
    );
    expect(u.kpis.tokens.value).toBe(260);
    expect(u.groups[0]?.label).toBe("mbp");
    expect(UsageResponse.parse((await app.inject({ method: "GET", url: "/api/usage" })).json()).range).toBe("30d");
    expect((await app.inject({ method: "GET", url: "/api/usage?range=1y" })).statusCode).toBe(400);
  });
});

describe("recent activity", () => {
  it("merges threads, jobs, PRs and CI newest first and caps at 48", () => {
    const sections = {
      host: null,
      system: null,
      ignoredDisks: [],
      projects: null,
      skills: null,
      agentConfig: null,
      terminals: null,
      tailscale: null,
      containers: null,
      executorCatalog: null,
      guestUpdates: null,
      security: null,
      llmThreads: {
        ok: true as const,
        t3codeRunning: false,
        counts: [],
        recent: [
          {
            source: "claude" as const,
            id: "1",
            title: "Fix hub",
            project: "/code/overwatch",
            provider: "anthropic",
            createdAt: null,
            updatedAt: "2026-12-14T10:00:00Z",
            archived: false,
          },
          {
            source: "codex" as const,
            id: "2",
            title: "Archived",
            project: null,
            provider: null,
            createdAt: null,
            updatedAt: "2026-12-14T11:00:00Z",
            archived: true,
          },
        ],
      },
      agentQueue: {
        ok: true as const,
        jobs: [
          {
            id: 5,
            title: "tests",
            project: "overwatch",
            branch: "main",
            state: "done",
            phase: null,
            lane: null,
            submittedAt: "2026-12-14T08:00:00Z",
            startedAt: null,
            finishedAt: "2026-12-14T09:00:00Z",
            exitCode: 0,
            peakMemoryBytes: null,
            cpuSeconds: null,
          },
          {
            id: 6,
            title: "never",
            project: null,
            branch: null,
            state: "queued",
            phase: null,
            lane: null,
            submittedAt: null,
            startedAt: null,
            finishedAt: null,
            exitCode: null,
            peakMemoryBytes: null,
            cpuSeconds: null,
          },
        ],
      },
    };
    const snap = {
      proxmox: null,
      opnsense: null,
      k3s: null,
      tailscale: null,
      printer: null,
      printer3d: null,
      forges: {
        forges: [
          {
            name: "git",
            kind: "forgejo" as const,
            url: "u",
            error: null,
            repos: [],
            runs: [
              {
                repo: "a/b",
                id: "1",
                status: "success" as const,
                branch: "main",
                startedAt: "2026-12-14T07:00:00Z",
                durationSec: 5,
                htmlUrl: null,
              },
            ],
            prs: [
              {
                repo: "a/b",
                number: 3,
                title: "Add x",
                author: "phone",
                updatedAt: "2026-12-14T12:00:00Z",
                htmlUrl: "https://git/a/b/pulls/3",
              },
            ],
          },
        ],
      },
    };
    const items = ActivityList.parse({ items: recentActivity([{ id: "h1", name: "mbp", sections }], snap) }).items;
    expect(items.map((i) => i.kind)).toEqual(["pr", "thread", "job", "ci"]);
    expect(items[1]).toMatchObject({ agent: "claude", host: "mbp", hostId: "h1", subtitle: "overwatch · anthropic" });
    expect(items[1]?.href).toBeUndefined(); // no project reported for the thread's folder
    expect(items[2]?.href).toBe("/queue?job=h1%3A5");
    const flood = {
      ...sections,
      llmThreads: {
        ...sections.llmThreads,
        recent: Array.from({ length: 100 }, (_, i) => ({
          source: "claude" as const,
          id: String(i),
          title: `t${i}`,
          project: null,
          provider: null,
          createdAt: null,
          updatedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
          archived: false,
        })),
      },
    };
    const capped = recentActivity([{ id: "h1", name: "mbp", sections: flood }], snap);
    expect(capped).toHaveLength(48);
    expect(capped.map((i) => Date.parse(i.at))).toEqual(capped.map((i) => Date.parse(i.at)).toSorted((a, b) => b - a));
  });

  it("serves /api/activity/recent", async () => {
    const { app } = await makeApp();
    expect(ActivityList.parse((await app.inject({ method: "GET", url: "/api/activity/recent" })).json()).items).toEqual(
      [],
    );
  });
});

describe("threadHref", () => {
  it("links a thread to the deepest reported project holding its folder, else nothing", () => {
    const projects = ["/code/overwatch", "/code/overwatch/apps/sub", "/code/other"];
    expect(threadHref("h1", "/code/overwatch/apps/hub", projects)).toBe("/projects?host=h1&path=%2Fcode%2Foverwatch");
    expect(threadHref("h1", "/code/overwatch/apps/sub/x", projects)).toBe(
      "/projects?host=h1&path=%2Fcode%2Foverwatch%2Fapps%2Fsub",
    );
    expect(threadHref("h1", "/code/overwatch-2", projects)).toBeNull(); // prefix of a name is not a match
    expect(threadHref("h1", "scratch", projects)).toBeNull(); // T3 Code project names
    expect(threadHref("h1", null, projects)).toBeNull();
  });
});
