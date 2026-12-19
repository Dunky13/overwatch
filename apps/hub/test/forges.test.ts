import { describe, expect, it } from "vitest";
import { readSnapshot } from "../src/integrations/store.ts";
import { baseEnv, fakeFetch, makeApp, type Handler } from "./helpers.ts";

const poll = async (kind: "forgejo" | "github", handler: Handler) => {
  const env = {
    ...baseEnv,
    FORGES: JSON.stringify([{ name: "f", kind, url: "http://f.test", tokenEnv: "FORGE_TOKEN" }]),
    FORGE_TOKEN: "tok",
  };
  const f = fakeFetch((c) => {
    if (c.url.includes("/pulls")) return { body: [] };
    return handler(c);
  });
  const { runtimes, db } = await makeApp({ env, fetch: f.fn });
  await runtimes.find((r) => r.id === "forges")?.poll();
  const snap = readSnapshot(db, "forges");
  return { runs: snap?.id === "forges" ? snap.data.forges[0]?.runs : undefined, calls: f.calls };
};

// Shapes captured from Forgejo 17.0.2 (extra keys trimmed).
const forgejoRepos = { data: [{ full_name: "o/r", html_url: "u" }] };
const waitingRun = (id: number, extra: object = {}) => ({
  id,
  status: "waiting",
  created: "2026-12-18T14:34:58Z",
  prettyref: "main",
  html_url: `http://f.test/o/r/actions/runs/${id}`,
  need_approval: false,
  ...extra,
});

describe("forge runs carry queuedAt", () => {
  it("reads Forgejo waiting runs from /actions/runs, skips ones awaiting approval, keeps tasks for results", async () => {
    const { runs } = await poll("forgejo", (c) => {
      if (c.url.includes("/repos/search")) return { body: forgejoRepos };
      if (c.url.includes("/actions/runs") && c.url.includes("status=waiting"))
        return {
          body: {
            total_count: 4,
            workflow_runs: [
              waitingRun(7),
              waitingRun(8, { need_approval: true }),
              waitingRun(9, { status: "running" }), // a Forgejo that ignores ?status= must not count it
              // A re-run keeps the original `created`: the wait counts from `updated`.
              waitingRun(10, { created: "2026-12-11T09:00:00Z", updated: "2026-12-18T14:40:00Z" }),
            ],
          },
        };
      if (c.url.includes("/actions/tasks"))
        return {
          body: {
            workflow_runs: [
              {
                id: 1,
                status: "running",
                head_branch: "main",
                created_at: "2026-12-18T10:05:00Z",
                run_started_at: "2026-12-18T10:05:00Z",
              },
              { id: 2, status: "blocked", head_branch: "main", created_at: "2026-12-18T10:00:00Z" },
            ],
          },
        };
      return undefined;
    });
    expect(runs).toMatchObject([
      { id: "run-7", status: "queued", branch: "main", queuedAt: "2026-12-18T14:34:58.000Z", startedAt: null },
      { id: "run-10", queuedAt: "2026-12-18T14:40:00.000Z" },
      { id: "1", status: "running", startedAt: "2026-12-18T10:05:00.000Z" },
      { id: "2", status: "queued" },
    ]);
    expect(runs?.[3]).not.toHaveProperty("queuedAt");
    expect(runs).toHaveLength(4);
  });
  it("sets queuedAt on GitHub queued runs only, using the later of created_at and run_started_at on a re-run", async () => {
    const { runs, calls } = await poll("github", (c) => {
      if (c.url.includes("/user/repos")) return { body: [{ full_name: "o/r", html_url: "u" }] };
      if (c.url.includes("/actions/runs"))
        return {
          body: {
            workflow_runs: [
              { id: 1, status: "queued", created_at: "2026-12-18T10:00:00Z" },
              {
                id: 2,
                status: "queued",
                created_at: "2026-12-18T10:00:00Z",
                run_started_at: "2026-12-18T11:30:00Z",
              },
              { id: 3, status: "waiting", created_at: "2026-12-18T10:00:00Z" },
              { id: 4, status: "pending", created_at: "2026-12-18T10:00:00Z" },
              { id: 5, status: "in_progress", run_started_at: "2026-12-18T10:05:00Z" },
            ],
          },
        };
      return undefined;
    });
    expect(runs?.map((r) => r.queuedAt)).toEqual([
      "2026-12-18T10:00:00.000Z",
      "2026-12-18T11:30:00.000Z",
      undefined,
      undefined,
      undefined,
    ]);
    expect(runs?.map((r) => r.status)).toEqual(["queued", "queued", "queued", "queued", "running"]);
    expect(calls.some((c) => c.url.includes("status=waiting"))).toBe(false);
  });
});
