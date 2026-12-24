import { describe, expect, it } from "vitest";
import type { Plan } from "@overwatch/protocol";
import { whatsGoingOn } from "../src/activity.ts";
import { computeAttention, unpackSnapshots } from "../src/attention.ts";
import { migrateDb, openDb } from "../src/db/client.ts";
import { hosts as hostTable } from "../src/db/schema.ts";
import { emptySections, listHosts } from "../src/integrations/daemons/hosts.ts";
import { readSnapshot, saveError, saveOk } from "../src/integrations/store.ts";
import { migrationsDir, pveInfo, seedSection } from "./helpers.ts";

const now = new Date("2026-12-23T12:00:00Z");
const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
const span = (from: number, to: number, status: "completed" | "running" | "stopped" | "failed") => ({
  start: ago(from),
  end: ago(to),
  turns: 1,
  status,
});
const thread = (id: string, spans: ReturnType<typeof span>[]) => ({
  id,
  title: id,
  project: "/code/app",
  provider: null,
  fork: false,
  spans,
});
const transcript = (id: string, project: string, updated: number) => ({
  source: "claude" as const,
  id,
  title: id,
  project,
  provider: null,
  createdAt: ago(updated + 10),
  updatedAt: ago(updated),
  archived: false,
});
const job = (id: number, state: string, exitCode: number | null, finished: number | null) => ({
  id,
  title: `job ${id}`,
  project: "app",
  branch: null,
  state,
  phase: null,
  lane: null,
  submittedAt: ago(90),
  startedAt: state === "queued" ? null : ago(80),
  finishedAt: finished === null ? null : ago(finished),
  exitCode,
  peakMemoryBytes: null,
  cpuSeconds: null,
});

describe("what is going on", () => {
  const sections = {
    ...emptySections(),
    llmThreads: {
      ok: true as const,
      t3codeRunning: true,
      counts: [],
      recent: [transcript("same work", "/code/app", 1), transcript("by hand", "/code/other", 1)],
      timeline: {
        since: ago(9999),
        threads: [
          thread("busy", [span(300, 200, "completed"), span(5, 0, "running")]),
          thread("finished", [span(60, 50, "completed")]),
          thread("old", [span(3000, 2900, "completed")]),
        ],
      },
    },
    agentQueue: {
      ok: true as const,
      jobs: [
        job(1, "running", null, null),
        job(2, "queued", null, null),
        job(3, "done", 0, 10),
        job(4, "done", 1, 20),
        job(5, "done", 130, 30),
      ],
    },
  };
  const run = (online: boolean, plans: Plan[] = []) =>
    whatsGoingOn([{ id: "h", name: "mac", online, sections }], unpackSnapshots([]), plans, now);

  it("splits work into running, waiting and ended with its outcome, and names the machine", () => {
    const r = run(true);
    expect(r.running.map((i) => [i.title, i.where])).toEqual([
      ["busy", "mac"],
      ["by hand", "mac"],
      ["job 1", "mac"],
    ]);
    expect(r.waiting).toBe(1);
    expect(r.ended.map((i) => [i.title, i.state])).toEqual([
      ["job 3", "done"],
      ["job 4", "failed"],
      ["job 5", "stopped"],
      ["finished", "done"],
    ]);
  });

  it("keeps a session started by hand in a T3 project, and leaves paused work out", () => {
    const mine = {
      ...sections,
      llmThreads: { ...sections.llmThreads, recent: [transcript("by hand", "/code/app", 100)] },
      agentQueue: { ok: true as const, jobs: [job(6, "paused", null, null), job(7, "expired", null, null)] },
    };
    const r = whatsGoingOn([{ id: "h", name: "mac", online: true, sections: mine }], unpackSnapshots([]), [], now);
    expect(r.ended.map((i) => i.title)).toContain("by hand");
    expect([...r.running, ...r.ended].filter((i) => i.kind === "job")).toEqual([]);
    expect(r.waiting).toBe(0);
  });

  it("never lets one CI run hide a failed or running one of the same branch", () => {
    const ci = (id: string, status: "success" | "failure" | "running", start: number, sec: number | null) => ({
      repo: "o/app",
      id,
      status,
      branch: "main",
      startedAt: ago(start),
      durationSec: sec,
      htmlUrl: null,
    });
    const forge = {
      name: "forgejo",
      kind: "forgejo" as const,
      url: "https://git.test",
      error: null,
      repos: [],
      prs: [],
      runs: [
        ci("1", "failure", 30, 60),
        ci("2", "success", 30, 300),
        ci("3", "running", 20, null),
        ci("4", "success", 40, 60),
      ],
    };
    const snap = { ...unpackSnapshots([]), forges: { forges: [forge] } };
    const r = whatsGoingOn([], snap, [], now);
    expect(r.running.map((i) => i.id)).toEqual(["ci:forgejo:o/app:3"]);
    expect(r.ended.map((i) => i.id)).toEqual(["ci:forgejo:o/app:2", "ci:forgejo:o/app:1"]);
  });

  it("claims nothing runs on a machine that does not report", () => {
    expect(run(false).running).toEqual([]);
  });

  it("lists what Overwatch really did, not a practice run", () => {
    const plan = (id: string, dryRun: boolean): Plan => ({
      id,
      actionId: "proxmox.power",
      title: "Restart app",
      createdAt: ago(5),
      expiresAt: ago(-5),
      input: {},
      confirm: "app",
      reclaim: null,
      warnings: [],
      steps: [],
      status: "succeeded",
      execution: { planId: id, dryRun, status: "succeeded", steps: [], startedAt: ago(4), finishedAt: ago(3) },
    });
    const ended = run(true, [plan("a", false), plan("b", true)]).ended.filter((i) => i.kind === "action");
    expect(ended.map((i) => i.id)).toEqual(["action:a"]);
  });
});

describe("machines that are switched off on purpose", () => {
  const node = (name: string, ready: boolean, cordoned: boolean) => ({
    name,
    ready,
    cordoned,
    kubeletVersion: "v1",
    cpuAllocatable: 4,
    memAllocatableBytes: 1,
    cpuUsage: null,
    memUsageBytes: null,
    podCount: 0,
    labels: {},
    controlPlane: false,
    osImage: "",
    kernelVersion: "",
  });
  const world = (applying: string[] = [], seen = 60, polled = now) => {
    const { db } = openDb(":memory:");
    migrateDb(db, migrationsDir);
    for (const n of ["perseus", "lyra"]) {
      db.insert(hostTable)
        .values({ id: n, name: n, roles: "[]", createdAt: now, lastSeenAt: new Date(ago(seen)) })
        .run();
      seedSection(db, n, "host", { ...pveInfo, hostname: n, roles: ["pi"] });
    }
    const data = {
      nodes: [node("perseus", false, true), node("lyra", false, false)],
      pods: [],
      upgradePlans: [
        { name: "k3s-agent", version: "v1", applying, selector: { matchLabels: {}, matchExpressions: [] } },
      ],
      latestK3s: null,
      notReadyPods: [],
      warningEvents: [],
      totalRestarts: 0,
      metricsServer: true,
    };
    saveOk(db, { id: "k3s", data }, polled);
    return db;
  };
  const kinds = (db: ReturnType<typeof world>) =>
    computeAttention({
      now,
      snapshots: [readSnapshot(db, "k3s")].filter((x) => x !== null),
      statuses: [],
      hosts: listHosts(db, now),
      guestsRunningYesterday: new Set(),
      pairings: [],
    }).map((i) => i.title);

  it("are not a problem, while a node that just vanished still is", () => {
    const db = world();
    expect(listHosts(db, now).map((h) => [h.row.name, h.summary.asleep])).toEqual([
      ["lyra", false],
      ["perseus", true],
    ]);
    expect(kinds(db)).toEqual(["k3s node lyra is not ready", "lyra stopped reporting"]);
  });

  it("are not assumed for a node an upgrade is working on, one whose machine still reports, or on an old answer", () => {
    expect(listHosts(world(["perseus"]), now).some((h) => h.summary.asleep)).toBe(false);
    expect(kinds(world([], 0))).toEqual(["k3s node lyra is not ready", "k3s node perseus is not ready"]);
    expect(listHosts(world([], 60, new Date(ago(30))), now).some((h) => h.summary.asleep)).toBe(false);
  });

  it("are not assumed when the cluster cannot be asked", () => {
    const db = world();
    saveError(db, "k3s", "timeout", now);
    expect(listHosts(db, now).some((h) => h.summary.asleep)).toBe(false);
  });
});
