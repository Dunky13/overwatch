import { describe, expect, it } from "vitest";
import { ExecutionResult, Plan, ReportResponse, SkillList } from "@overwatch/protocol";
import { executorJobs } from "../src/db/schema.ts";
import { enrolHost } from "../src/integrations/daemons/hosts.ts";
import { fullEnv } from "./helpers.ts";
import { jsonH, setup } from "./world.ts";

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const today = new Date().toLocaleDateString("en-CA");
const host = (hostname: string) => ({
  hostname,
  os: "macos" as const,
  osVersion: "27",
  kernel: "x",
  arch: "aarch64",
  model: null,
  cpuCount: 8,
  memTotalBytes: 1,
  bootTime: "2026-12-01T00:00:00Z",
  daemonVersion: "0.1.1",
  roles: [],
});
const skill = (name: string, extra: object) => ({
  name,
  description: null,
  path: `/s/${name}`,
  realPath: `/s/${name}`,
  ...extra,
});

async function world(withState = true) {
  const ctx = await setup({}, { ...fullEnv, OVERWATCH_DRY_RUN: "false" });
  const mbp = enrolHost(ctx.db, { name: "mbp", roles: ["workstation"], executor: false }, new Date());
  const skills = [
    skill("pr", { scope: "claude", ...(withState ? { state: "on" } : {}) }),
    skill("fd", { scope: "plugin", plugin: "fd@m", ...(withState ? { pluginEnabled: false } : {}) }),
  ];
  const report = async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/daemon/v1/report",
      headers: { ...jsonH, ...bearer(mbp.token) },
      payload: {
        protocol: 1,
        sentAt: new Date().toISOString(),
        host: host("mbp"),
        skills: { ok: true, skills },
        llmUsage: {
          ok: true,
          windowDays: 35,
          days: [],
          skills: [
            { date: today, skill: "pr", count: 3 },
            { date: today, skill: "fd:fd", count: 1 },
            { date: today, skill: "compact", count: 9 },
          ],
        },
      },
    });
    expect(res.statusCode).toBe(200);
    return ReportResponse.parse(res.json());
  };
  await report();
  return { ...ctx, mbp, report };
}

describe("skills: usage and state", () => {
  it("serves usage per host and skill name", async () => {
    const { app, mbp } = await world();
    const list = SkillList.parse((await app.inject({ method: "GET", url: "/api/skills" })).json());
    expect(list.usage.toSorted((a, b) => a.skill.localeCompare(b.skill))).toEqual([
      { hostId: mbp.hostId, skill: "compact", last30d: 9, lastUsed: today },
      { hostId: mbp.hostId, skill: "fd:fd", last30d: 1, lastUsed: today },
      { hostId: mbp.hostId, skill: "pr", last30d: 3, lastUsed: today },
    ]);
    expect(list.skills.find((s) => s.name === "pr")?.state).toBe("on");
  });

  it("plans, delivers to that host in the report response, and completes on its result", async () => {
    const { plan, execute, mbp, report, app, db, pveHost, setTick } = await world();
    const p = Plan.parse(
      (await plan("skills.set-state", { target: "skill", host: mbp.hostId, skill: "pr", state: "off" })).json(),
    );
    expect(p.steps[0]?.request).toMatchObject({
      kind: "executor",
      hostId: mbp.hostId,
      spec: { kind: "skill-settings", overrides: { pr: "off" }, plugins: {} },
    });
    // The Mac's daemon: picks the job up from its report response and posts the result.
    const delivered: string[] = [];
    setTick(() => {
      void (async () => {
        const job = (await report()).job;
        if (!job) return;
        delivered.push(job.spec.kind);
        // The community-scripts executor is never handed this job.
        const next = await app.inject({
          method: "GET",
          url: "/api/daemon/v1/jobs/next",
          headers: bearer(pveHost.token),
        });
        expect(next.statusCode).toBe(204);
        await app.inject({
          method: "POST",
          url: `/api/daemon/v1/jobs/${job.id}/result`,
          headers: { ...jsonH, ...bearer(mbp.token) },
          payload: { jobId: job.id, status: "succeeded", exitCode: 0, logTail: "updated", finishedAt: null },
        });
      })();
    });
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "pr" })).json());
    expect(r.status).toBe("succeeded");
    expect(delivered).toEqual(["skill-settings"]);
    expect(db.select().from(executorJobs).get()).toMatchObject({ hostId: mbp.hostId, kind: "skill-settings" });

    const plug = await plan("skills.set-state", { target: "plugin", host: mbp.hostId, plugin: "fd@m", enabled: true });
    expect(Plan.parse(plug.json()).steps[0]?.request).toMatchObject({
      spec: { kind: "skill-settings", overrides: {}, plugins: { "fd@m": true } },
    });
    expect(
      (await plan("skills.set-state", { target: "skill", host: mbp.hostId, skill: "nope", state: "off" })).statusCode,
    ).toBe(404);
  });

  it("refuses hosts whose daemon does not report states yet", async () => {
    const { plan, mbp } = await world(false);
    const res = await plan("skills.set-state", { target: "skill", host: mbp.hostId, skill: "pr", state: "off" });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("0.1.1");
  });
});
