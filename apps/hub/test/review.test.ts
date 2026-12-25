import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type DaemonReport, ExecutionResult, HostSummary, Plan, ProjectActivity } from "@overwatch/protocol";
import { failPlan, recoverInterrupted } from "../src/actions/engine.ts";
import type { Authenticator } from "../src/auth.ts";
import {
  actionPlans,
  daemonSections,
  executorJobs,
  hosts,
  metricRollups,
  metricSamples,
  projectCommitDays,
} from "../src/db/schema.ts";
import { parseEnv } from "../src/env.ts";
import { enrolHost } from "../src/integrations/daemons/hosts.ts";
import { deriveMetrics } from "../src/integrations/daemons/ingest.ts";
import { parseQuantity } from "../src/integrations/k3s/index.ts";
import { renderInstallScript } from "../src/install-script.ts";
import { JOB_QUEUE_MAX_AGE_MS } from "../src/jobs.ts";
import { rollupAndPrune, writeSamples } from "../src/metrics.ts";
import { createReleaseStore, targetFor } from "../src/releases.ts";
import { baseEnv, fakeFetch, fullEnv, makeApp } from "./helpers.ts";
import { jsonH, launch, setup, type World } from "./world.ts";

// The hub runs in this process, so the installer must run asynchronously (spawnSync would block the server).
function runAsync(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const killer = setTimeout(() => (child.pid ? process.kill(-child.pid, "SIGKILL") : undefined), 15_000);
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(killer);
      resolve({ status, stderr });
    });
  });
}

const denyAll: Authenticator = { mount() {}, authenticate: async () => null };
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(request));
    let data = "";
    socket.on("data", (d) => (data += d.toString()));
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
}
const statusOf = (response: string) => Number(/^HTTP\/1\.1 (\d{3})/.exec(response)?.[1]);

describe("route-level auth (no URL string matching)", () => {
  async function listening() {
    const ctx = await makeApp({ overrides: { auth: denyAll } });
    await ctx.app.listen({ port: 0, host: "127.0.0.1" });
    const addr = ctx.app.server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    return { ...ctx, port: addr.port };
  }

  it("absolute-form request targets cannot bypass owner or host auth", async () => {
    const { app, port } = await listening();
    const id = "11111111-1111-4111-8111-111111111111";
    const cases = [
      `GET http://example.com/api/hosts HTTP/1.1`,
      `GET http://example.com/api/pairings HTTP/1.1`,
      `POST http://example.com/api/pairings/${id}/approve HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`.replace(
        "\r\n\r\n{}",
        "",
      ),
      `GET http://example.com/api/overview HTTP/1.1`,
      `GET http://example.com/api/daemon/v1/jobs/next HTTP/1.1`,
      `GET http://example.com/api/daemon/v1/update?target=aarch64-apple-darwin&current=0.1.0 HTTP/1.1`,
    ];
    for (const line of cases) {
      const res = await rawRequest(port, `${line}\r\nHost: example.com\r\nConnection: close\r\n\r\n`);
      expect(statusOf(res), line).toBe(401);
    }
    // The public allowlist still works in absolute form, and plain origin-form requests are denied the same way.
    expect(
      statusOf(await rawRequest(port, "GET http://x/api/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")),
    ).toBe(200);
    expect(statusOf(await rawRequest(port, "GET /api/hosts HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"))).toBe(
      401,
    );
    await app.close();
  });

  it("every registered route is owner-auth, host-auth, or on the explicit public allowlist", async () => {
    const { app } = await makeApp();
    await app.ready();
    const table = app.routeTable.filter((r) => r.method !== "HEAD");
    const publicRoutes = table
      .filter((r) => r.auth === "public")
      .map((r) => `${r.method} ${r.url}`)
      .toSorted();
    expect(publicRoutes).toEqual(
      [
        "GET /api/daemon/v1/bootstrap/:file",
        "GET /api/daemon/v1/pair/:pairingId",
        "GET /api/health",
        "GET /install.sh",
        "POST /api/daemon/v1/pair",
      ].toSorted(),
    );
    const hostRoutes = table
      .filter((r) => r.auth === "host")
      .map((r) => `${r.method} ${r.url}`)
      .toSorted();
    expect(hostRoutes).toEqual(
      [
        "GET /api/daemon/v1/jobs/next",
        "GET /api/daemon/v1/update",
        "GET /api/daemon/v1/update/:version/:target",
        "POST /api/daemon/v1/jobs/:id/result",
        "POST /api/daemon/v1/report",
      ].toSorted(),
    );
    const owner = table.filter((r) => r.auth === "owner");
    expect(owner.length).toBeGreaterThan(20);
    expect(
      owner
        .filter((r) => r.url.startsWith("/api/print"))
        .map((r) => `${r.method} ${r.url}`)
        .toSorted(),
    ).toEqual([
      "DELETE /api/print/jobs/:id",
      "GET /api/print",
      "GET /api/print/options",
      "GET /api/printer3d/thumbnail",
      "POST /api/print",
    ]);
    expect(
      owner
        .filter((r) => r.url === "/api/scan" || r.url.startsWith("/api/scans"))
        .map((r) => `${r.method} ${r.url}`)
        .toSorted(),
    ).toEqual([
      "DELETE /api/scans/:id",
      "GET /api/scan",
      "GET /api/scans",
      "GET /api/scans/:id/file",
      "POST /api/scan",
      "POST /api/scans/:id/print",
    ]);
    // Nothing owner-only hides under the daemon prefix, and nothing public hides outside the allowlist.
    expect(owner.filter((r) => r.url.startsWith("/api/daemon/"))).toEqual([]);
    expect(table.every((r) => ["owner", "host", "public"].includes(r.auth))).toBe(true);
  });
});

describe("executor job lifecycle", () => {
  const specJob = (hostId: string, createdAt: Date, planId: string | null = null) => {
    const id = crypto.randomUUID();
    return {
      id,
      row: {
        id,
        hostId,
        planId,
        status: "queued",
        createdAt,
        spec: JSON.stringify({
          kind: "community-script.install",
          app: "x",
          ctid: 604,
          hostname: "x",
          mac: "02:ab:cd:00:06:04",
        }),
      },
    };
  };

  it("cancels the job when the hub gives up, so the daemon never receives it", async () => {
    let t = Date.parse("2026-12-14T10:00:00Z");
    const { plan, execute, db, setTick, pveHost, app } = await setup(
      {},
      { ...fullEnv, OVERWATCH_DRY_RUN: "false" },
      {
        now: () => new Date(t),
        sleep: async () => {
          t += 30 * 60_000; // the executor never reports; time runs out
        },
      },
    );
    setTick(() => {});
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "budget" })).json());
    expect(r.status).toBe("failed");
    const install = r.steps.find((s) => s.stepId === "install");
    expect(install?.response).toMatchObject({ status: "timeout", cancelled: true });
    // One 30 min tick: a job nobody fetched is given up on after 15 min, not after the time a running one may take.
    expect(t).toBe(Date.parse("2026-12-14T10:30:00Z"));
    expect(db.select().from(executorJobs).get()?.status).toBe("cancelled");
    const next = await app.inject({ method: "GET", url: "/api/daemon/v1/jobs/next", headers: bearer(pveHost.token) });
    expect(next.statusCode).toBe(204);
  });

  it("jobs/next hands out only young jobs, with a deadline, and cancels stale ones", async () => {
    const now = new Date("2026-12-14T10:00:00Z");
    const { app, db } = await makeApp({ now: () => now });
    const host = enrolHost(db, { name: "pve", roles: ["pve"], executor: true }, now);
    const stale = specJob(host.hostId, new Date(now.getTime() - JOB_QUEUE_MAX_AGE_MS - 1000));
    const fresh = specJob(host.hostId, new Date(now.getTime() - 60_000));
    db.insert(executorJobs).values([stale.row, fresh.row]).run();
    const res = await app.inject({ method: "GET", url: "/api/daemon/v1/jobs/next", headers: bearer(host.token) });
    expect(res.statusCode).toBe(200);
    const job = res.json();
    expect(job.id).toBe(fresh.id);
    expect(Date.parse(job.deadline) - now.getTime()).toBe(2 * 3600_000);
    expect(db.select().from(executorJobs).where(eq(executorJobs.id, stale.id)).get()?.status).toBe("cancelled");
  });

  it("a cancelled job cannot be reported on", async () => {
    const { app, db } = await makeApp();
    const host = enrolHost(db, { name: "pve", roles: ["pve"], executor: true }, new Date());
    const j = specJob(host.hostId, new Date());
    db.insert(executorJobs)
      .values({ ...j.row, status: "cancelled" })
      .run();
    const res = await app.inject({
      method: "POST",
      url: `/api/daemon/v1/jobs/${j.id}/result`,
      headers: { ...jsonH, ...bearer(host.token) },
      payload: { jobId: j.id, status: "running", exitCode: null, logTail: "", finishedAt: null },
    });
    expect(res.statusCode).toBe(409);
  });

  it("a cancelled update still reports how it ended, because the daemon does not stop it", async () => {
    const { app, db } = await makeApp();
    const host = enrolHost(db, { name: "pve", roles: ["pve"], executor: true }, new Date());
    const j = specJob(host.hostId, new Date());
    db.insert(executorJobs)
      .values({ ...j.row, kind: "guest.update", status: "cancelled", assignedAt: new Date() })
      .run();
    const report = async (status: string) =>
      (
        await app.inject({
          method: "POST",
          url: `/api/daemon/v1/jobs/${j.id}/result`,
          headers: { ...jsonH, ...bearer(host.token) },
          payload: { jobId: j.id, status, exitCode: null, logTail: "pct rollback", finishedAt: null },
        })
      ).statusCode;
    expect([await report("running"), await report("failed"), await report("succeeded")]).toEqual([409, 200, 409]);
    expect(db.select().from(executorJobs).get()).toMatchObject({ status: "failed", logTail: "pct rollback" });
  });

  it("boot sweep fails plans that were executing and cancels their pending jobs", async () => {
    const now = new Date("2026-12-14T10:00:00Z");
    const { db } = await makeApp();
    const host = enrolHost(db, { name: "pve", roles: ["pve"], executor: true }, now);
    db.insert(actionPlans)
      .values({
        id: "p1",
        actionId: "community-scripts.launch",
        title: "t",
        input: "{}",
        steps: "[]",
        confirm: "x",
        warnings: "[]",
        status: "executing",
        createdAt: now,
        expiresAt: new Date(now.getTime() + 1000),
      })
      .run();
    const j = specJob(host.hostId, now, "p1");
    db.insert(executorJobs).values(j.row).run();
    expect(recoverInterrupted(db, now)).toBe(1);
    const plan = db.select().from(actionPlans).get();
    expect(plan?.status).toBe("failed");
    expect(plan?.execution).toContain("hub restarted");
    expect(db.select().from(executorJobs).get()?.status).toBe("cancelled");
  });
});

describe("execute lifecycle", () => {
  it("dry-run is terminal: a dry-run-complete plan cannot be executed again", async () => {
    const { plan, execute, app } = await setup();
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    expect((await execute(p.id, { confirmation: "budget" })).statusCode).toBe(200);
    expect(Plan.parse((await app.inject({ method: "GET", url: `/api/actions/plans/${p.id}` })).json()).status).toBe(
      "dry-run-complete",
    );
    const again = await execute(p.id, { confirmation: "budget" });
    expect(again.statusCode).toBe(409);
    expect(again.json().message).toMatch(/dry-run/);
  });

  it("returns progress (never a 500) when the first step outlives the response wait", async () => {
    let t = Date.parse("2026-12-14T10:00:00Z");
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { plan, execute, app, setTick } = await setup(
      {},
      { ...fullEnv, OVERWATCH_DRY_RUN: "false" },
      {
        now: () => new Date(t),
        executeWaitMs: 40,
        sleep: async () => {
          await gate;
          t += 60 * 60_000;
        },
      },
    );
    setTick(() => {});
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    const res = await execute(p.id, { confirmation: "budget" });
    expect(res.statusCode).toBe(200);
    const progress = ExecutionResult.parse(res.json());
    expect(progress.status).toBe("running");
    expect(progress.steps.length).toBeGreaterThan(0); // kea-reserve and kea-apply already ran
    release();
    await new Promise((r) => setTimeout(r, 50));
    const final = Plan.parse((await app.inject({ method: "GET", url: `/api/actions/plans/${p.id}` })).json());
    expect(final.status).toBe("failed"); // executor timed out; terminal and persisted
  });

  it("a plan creation failure is a typed 502 with a human message", async () => {
    const { plan } = await setup({ pveDown: true });
    const res = await plan("community-scripts.launch", launch);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ statusCode: 502, error: "Bad Gateway" });
    expect(res.json().message).toMatch(/^Planning failed: .*500/);
  });
});

describe("check-then-create at execute time", () => {
  const live = { ...fullEnv, OVERWATCH_DRY_RUN: "false" };

  it("aborts when the allocation changed since planning, before any write", async () => {
    const w: World = {};
    const { plan, execute, f } = await setup(w, live);
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    w.guests = [
      { type: "lxc", vmid: 604, name: "stopped", node: "pve", status: "stopped" },
      { type: "lxc", vmid: 605, name: "someone-else", node: "pve", status: "running" }, // took our CTID meanwhile
    ];
    f.calls.length = 0;
    const res = await execute(p.id, { confirmation: "budget" });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/State changed since planning/);
    expect(f.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("serialises executions: two plans cannot take the same CTID", async () => {
    const w: World = {};
    const { plan, execute, setTick, db } = await setup(w, live);
    // The install "completes" and the new container then exists in Proxmox.
    setTick(() => {
      db.update(executorJobs).set({ status: "succeeded", exitCode: 0, finishedAt: new Date() }).run();
      w.guests = [
        { type: "lxc", vmid: 604, name: "stopped", node: "pve", status: "stopped" },
        { type: "lxc", vmid: 605, name: "budget", node: "pve", status: "running" },
      ];
    });
    const a = Plan.parse((await plan("community-scripts.launch", launch)).json());
    const b = Plan.parse((await plan("community-scripts.launch", { ...launch, hostname: "other" })).json());
    expect(a.title).toContain("CTID 605");
    expect(b.title).toContain("CTID 605"); // planned before the first one ran
    const [ra, rb] = await Promise.all([
      execute(a.id, { confirmation: "budget" }),
      execute(b.id, { confirmation: "other" }),
    ]);
    expect([ra.statusCode, rb.statusCode].toSorted()).toEqual([200, 409]);
    expect(ra.statusCode).toBe(200);
    expect(rb.json().message).toMatch(/State changed/);
  });
});

describe("final verification step", () => {
  const live = { ...fullEnv, OVERWATCH_DRY_RUN: "false" };

  it("is planned last for published apps, skipped for exposure none, and shown as would-send in dry-run", async () => {
    const { plan, execute } = await setup();
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    expect(p.steps.at(-1)).toMatchObject({
      id: "verify",
      request: { kind: "verify", url: "https://budget.example.net/" },
    });
    const none = Plan.parse((await plan("community-scripts.launch", { ...launch, exposure: "none" })).json());
    expect(none.steps.some((s) => s.id === "verify")).toBe(false);
    const dry = ExecutionResult.parse((await execute(p.id, { confirmation: "budget" })).json());
    expect(dry.steps.at(-1)).toMatchObject({
      stepId: "verify",
      status: "would-send",
      response: { verify: "https://budget.example.net/" },
    });
  });

  it("retries until the hostname answers with a non-5xx response", async () => {
    const { plan, execute, f } = await setup({ siteStatuses: [503, 502] }, live);
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    const r = ExecutionResult.parse((await execute(p.id, { confirmation: "budget" })).json());
    expect(r.status).toBe("succeeded");
    expect(r.steps.at(-1)).toMatchObject({ stepId: "verify", status: "ok", response: { status: 200, attempt: 3 } });
    expect(f.calls.filter((c) => c.url === "https://budget.example.net/")).toHaveLength(3);
  });

  it("fails the execution when the name never resolves or keeps answering 5xx", async () => {
    const noDns = await setup({}, live, { lookup: async () => [] });
    const p1 = Plan.parse((await noDns.plan("community-scripts.launch", launch)).json());
    const r1 = ExecutionResult.parse((await noDns.execute(p1.id, { confirmation: "budget" })).json());
    expect(r1.status).toBe("failed");
    expect(r1.steps.at(-1)).toMatchObject({ stepId: "verify", status: "failed", response: { attempts: 12 } });
    const bad = await setup({ siteStatuses: Array(12).fill(502) }, live);
    const p2 = Plan.parse((await bad.plan("community-scripts.launch", launch)).json());
    expect(ExecutionResult.parse((await bad.execute(p2.id, { confirmation: "budget" })).json()).status).toBe("failed");
  });
});

describe("script mirror authority", () => {
  it("requires the app in the PVE host's mirror and a reported mirror", async () => {
    const { plan, db, app } = await setup();
    const missing = await plan("community-scripts.launch", { ...launch, app: "not-mirrored" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().message).toMatch(/not in the script mirror on pve/);
    const cat = (await app.inject({ method: "GET", url: "/api/catalog/community-scripts" })).json();
    expect(cat.apps.map((a: { slug: string }) => a.slug)).toEqual(["actualbudget", "docker", "other-app"]);
    expect(cat.apps[0]).toMatchObject({ name: "Actual Budget", port: 5006 }); // remote catalog adds metadata
    expect(cat.apps[2]).toMatchObject({ name: "other-app", port: null }); // the mirror alone is enough
    db.delete(daemonSections).where(eq(daemonSections.section, "executorCatalog")).run();
    const none = await plan("community-scripts.launch", launch);
    expect(none.statusCode).toBe(409);
    expect(none.json().message).toMatch(/has not reported its script mirror/);
  });

  it("ingests the executorCatalog section a daemon reports", async () => {
    const { app, db } = await makeApp();
    const { token, hostId } = enrolHost(db, { name: "pve", roles: ["pve"], executor: true }, new Date());
    const report = {
      protocol: 1,
      sentAt: "2026-12-14T10:00:00Z",
      host: {
        hostname: "pve",
        os: "linux",
        osVersion: "13",
        kernel: "6",
        arch: "x86_64",
        model: null,
        cpuCount: 2,
        memTotalBytes: 1,
        bootTime: "2026-12-01T00:00:00Z",
        daemonVersion: "0.1.0",
        roles: ["pve"],
      },
      executorCatalog: { ok: true, scriptsDir: "/usr/local/community-scripts", apps: ["actualbudget"] },
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/daemon/v1/report",
          headers: { ...jsonH, ...bearer(token) },
          payload: report,
        })
      ).statusCode,
    ).toBe(200);
    const detail = (await app.inject({ method: "GET", url: `/api/hosts/${hostId}` })).json();
    expect(detail.executorCatalog).toMatchObject({ ok: true, apps: ["actualbudget"] });
    expect(detail.genericSections).toEqual([]);
  });
});

describe("executor flag management", () => {
  it("approve and PATCH only allow the executor on a pve host, with audit", async () => {
    const { app, db } = await makeApp();
    const pair = async (hostname: string) => {
      const secret = "A".repeat(43);
      const res = await app.inject({
        method: "POST",
        url: "/api/daemon/v1/pair",
        headers: jsonH,
        payload: {
          code: "123456",
          secret,
          host: {
            hostname,
            os: "linux",
            osVersion: "13",
            kernel: "6",
            arch: "x86_64",
            model: null,
            cpuCount: 1,
            memTotalBytes: 1,
            bootTime: "2026-12-01T00:00:00Z",
            daemonVersion: "0.1.0",
            roles: [],
          },
        },
      });
      return z.object({ pairingId: z.string() }).parse(res.json()).pairingId;
    };
    const id1 = await pair("pi-box");
    const bad = await app.inject({
      method: "POST",
      url: `/api/pairings/${id1}/approve`,
      headers: jsonH,
      payload: { roles: ["pi"], executor: true },
    });
    expect(bad.statusCode).toBe(422);
    const id2 = await pair("pve-box");
    const ok = await app.inject({
      method: "POST",
      url: `/api/pairings/${id2}/approve`,
      headers: jsonH,
      payload: { roles: ["pve"], executor: true },
    });
    expect(ok.statusCode).toBe(200);
    const hostId = ok.json().hostId;
    expect(db.select().from(hosts).where(eq(hosts.id, hostId)).get()?.executor).toBe(true);

    const patch = (body: object) =>
      app.inject({ method: "PATCH", url: `/api/hosts/${hostId}`, headers: jsonH, payload: body });
    expect((await patch({})).statusCode).toBe(400);
    const dropped = HostSummary.parse((await patch({ roles: ["server"] })).json());
    expect(dropped).toMatchObject({ roles: ["server"], executor: false }); // losing pve drops the flag
    expect((await patch({ executor: true })).statusCode).toBe(422);
    expect(HostSummary.parse((await patch({ roles: ["pve", "server"], executor: true })).json()).executor).toBe(true);
    expect(
      (await app.inject({ method: "PATCH", url: "/api/hosts/nope", headers: jsonH, payload: { executor: false } }))
        .statusCode,
    ).toBe(404);
    const audit = (await app.inject({ method: "GET", url: "/api/audit" })).json().entries;
    expect(audit.filter((e: { kind: string }) => e.kind === "update").length).toBe(2);
  });
});

describe("boot-time config checks", () => {
  const prod = {
    DATABASE_PATH: "/d",
    NODE_ENV: "production",
    OIDC_ISSUER: "https://a",
    OIDC_CLIENT_ID: "i",
    OIDC_CLIENT_SECRET: "s",
    OWNER_EMAIL: "a@b.c",
    BETTER_AUTH_SECRET: "x".repeat(32),
  };
  it("rejects a non-https PUBLIC_URL in production and broken SITE_LANES", () => {
    expect(() => parseEnv({ ...prod, PUBLIC_URL: "http://hub.example.com" })).toThrow(/https/);
    expect(parseEnv({ ...prod, PUBLIC_URL: "https://hub.example.com" }).publicUrl).toBe("https://hub.example.com");
    const lane = { node: "pve", vlan: 6, bridge: "vmbr2" };
    const lanes = (v: unknown) => parseEnv({ ...baseEnv, SITE_LANES: JSON.stringify(v) }).site.lanes;
    expect(lanes([lane])).toEqual([lane]);
    for (const bad of [[], [{ ...lane, vlan: 10 }], [{ ...lane, bridge: "vmbr2;id" }], [lane, { ...lane, node: "b" }]])
      expect(() => lanes(bad)).toThrow(/SITE_LANES/);
    expect(() => parseEnv({ ...baseEnv, SITE_LANES: "{" })).toThrow(/SITE_LANES/);
  });
  it("reports which auth variables are missing", () => {
    expect(() => parseEnv({ DATABASE_PATH: "/d", PUBLIC_URL: "http://x" })).toThrow(/OIDC_ISSUER.*OWNER_EMAIL/s);
  });
});

describe("host liveness, metrics and heatmap", () => {
  const info = (extra: Partial<DaemonReport["host"]> = {}): DaemonReport["host"] => ({
    hostname: "h",
    os: "linux",
    osVersion: "1",
    kernel: "1",
    arch: "x86_64",
    model: null,
    cpuCount: 1,
    memTotalBytes: 100,
    bootTime: "2026-12-01T00:00:00Z",
    daemonVersion: "0.1.0",
    roles: [],
    ...extra,
  });

  it("marks a host silent after 3 x its own reportIntervalSec (15 s fallback)", async () => {
    let t = Date.parse("2026-12-14T10:00:00Z");
    const { app, db } = await makeApp({ now: () => new Date(t) });
    const slow = enrolHost(db, { name: "slow", roles: [], executor: false }, new Date(t));
    const dflt = enrolHost(db, { name: "dflt", roles: [], executor: false }, new Date(t));
    const post = (token: string, host: object) =>
      app.inject({
        method: "POST",
        url: "/api/daemon/v1/report",
        headers: { ...jsonH, ...bearer(token) },
        payload: { protocol: 1, sentAt: new Date(t).toISOString(), host },
      });
    await post(slow.token, info({ hostname: "slow", reportIntervalSec: 60 }));
    await post(dflt.token, info({ hostname: "dflt" }));
    t += 100_000;
    const list = z
      .object({ hosts: z.array(HostSummary) })
      .parse((await app.inject({ method: "GET", url: "/api/hosts" })).json());
    expect(list.hosts.find((h) => h.name === "slow")?.online).toBe(true); // 100 s < 180 s
    expect(list.hosts.find((h) => h.name === "dflt")?.online).toBe(false); // 100 s > 45 s
  });

  it("writes host.load1 and no longer fakes commit activity as a metric", () => {
    const report: DaemonReport = {
      protocol: 1,
      sentAt: "2026-12-14T10:00:00Z",
      host: info(),
      system: {
        ok: true,
        cpuPercent: 1,
        perCorePercent: [],
        load: [0.5, 1, 2],
        memUsedBytes: 1,
        swapUsedBytes: 0,
        swapTotalBytes: 0,
        disks: [],
        net: [],
        temperaturesC: [],
        topProcesses: [],
        piThrottled: null,
      },
    };
    const samples = deriveMetrics("h", report, 1_000, null);
    expect(samples.find((s) => s.series === "host.load1")?.value).toBe(0.5);
    expect(samples.some((s) => s.series === "project.commit")).toBe(false);
  });

  it("stores commitsByDay once per repository and serves daily counts (replacing a day on re-report)", async () => {
    const now = new Date();
    const today = now.toLocaleDateString("en-CA");
    const { app, db } = await makeApp();
    const { hostId, token } = enrolHost(db, { name: "mbp", roles: [], executor: false }, now);
    // A row an older hub stored under the worktree's own path.
    db.insert(projectCommitDays).values({ hostId, path: "/wt/a-feat", date: today, count: 7 }).run();
    // And one for a worktree removed before the upgrade, which no report names any more.
    db.insert(projectCommitDays).values({ hostId, path: "/wt/a-gone", date: today, count: 4 }).run();
    const git = (count: number) => ({
      branch: "main",
      head: "a",
      lastCommitAt: null,
      lastCommitSubject: null,
      remotes: [],
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: 0,
      modified: 0,
      untracked: 0,
      stashes: 0,
      localBranches: 1,
      unpushedBranches: [],
      worktrees: [],
      latestTag: null,
      commitsByDay: [{ date: today, count }],
    });
    const post = (count: number) =>
      app.inject({
        method: "POST",
        url: "/api/daemon/v1/report",
        headers: { ...jsonH, ...bearer(token) },
        payload: {
          protocol: 1,
          sentAt: now.toISOString(),
          host: info({ hostname: "mbp" }),
          projects: {
            ok: true,
            roots: [],
            projects: [
              // An older daemon: no mainWorktree, each checkout lists the other (git puts the main first).
              {
                path: "/wt/a-feat",
                name: "a-feat",
                kind: "git",
                markers: [],
                lastModified: now.toISOString(),
                git: { ...git(count), branch: "feat", worktrees: ["/code/a"] },
              },
              {
                path: "/code/a",
                name: "a",
                kind: "git",
                markers: [],
                lastModified: now.toISOString(),
                git: { ...git(count), worktrees: ["/wt/a-feat"] },
              },
            ],
          },
        },
      });
    expect((await post(3)).statusCode).toBe(200);
    expect((await post(5)).statusCode).toBe(200);
    const act = ProjectActivity.parse(
      (await app.inject({ method: "GET", url: "/api/projects/activity?days=90" })).json(),
    );
    expect(act.totals).toEqual([{ date: today, count: 5 }]);
    expect(act.projects).toHaveLength(1);
    expect(act.projects[0]).toMatchObject({ path: "/code/a", name: "a", total: 5, hostName: "mbp" });
    expect((await app.inject({ method: "GET", url: "/api/projects/activity?days=0" })).statusCode).toBe(400);
  });

  it("rolls up late and backdated samples, and drops samples too old to roll up coherently", async () => {
    const { db } = await makeApp();
    const now = Date.parse("2026-12-14T12:00:00Z");
    const bucket = Date.parse("2026-12-14T06:00:00Z"); // far older than the last rollup run's 3 h window
    writeSamples(db, [{ series: "s", scope: "x", ts: bucket + 1000, value: 10 }], now);
    rollupAndPrune(db, now);
    expect(db.select().from(metricRollups).get()).toMatchObject({ bucket, avg: 10, count: 1 });
    writeSamples(db, [{ series: "s", scope: "x", ts: bucket + 2000, value: 30 }], now); // arrives late
    rollupAndPrune(db, now + 60_000);
    expect(db.select().from(metricRollups).get()).toMatchObject({ avg: 20, min: 10, max: 30, count: 2 });
    writeSamples(db, [{ series: "s", scope: "x", ts: now - 3 * 24 * 3600_000, value: 99 }], now); // older than 48 h
    expect(
      db
        .select()
        .from(metricSamples)
        .all()
        .some((s) => s.value === 99),
    ).toBe(false);
  });
});

describe("strict parsing and corrupt state", () => {
  it("rejects unknown Kubernetes quantity units and shapes instead of returning 0", () => {
    expect(parseQuantity("250m")).toBeCloseTo(0.25);
    expect(parseQuantity("1Gi")).toBe(1024 ** 3);
    expect(parseQuantity("2")).toBe(2);
    expect(() => parseQuantity("5Zi")).toThrow(/unknown unit "Zi"/);
    expect(() => parseQuantity("lots")).toThrow(/invalid Kubernetes quantity/);
  });

  it("surfaces a corrupt release manifest in the daemons integration status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-rel-"));
    mkdirSync(join(dir, "0.3.0"));
    writeFileSync(join(dir, "0.3.0", "manifest.json"), "{ not json");
    const problems: string[] = [];
    const store = createReleaseStore(dir, (m) => problems.push(m));
    expect(store.latestFor("x86_64-unknown-linux-musl")).toBeNull();
    expect(store.problems()).toHaveLength(1);
    expect(problems[0]).toMatch(/0\.3\.0/);

    const { app, runtimes } = await makeApp({ env: { ...baseEnv, DAEMON_RELEASES_DIR: dir } });
    await runtimes.find((r) => r.id === "daemons")?.poll();
    const detail = (await app.inject({ method: "GET", url: "/api/integrations/daemons" })).json();
    expect(detail.status.status).toBe("error");
    expect(detail.status.lastError).toMatch(/corrupt daemon release manifest: 0\.3\.0/);
  });
});

describe("install.sh hardening and signed statement", () => {
  const key = "A7D+qe69hWecZEPDSNF8bUOH5Qk6Yy9oKjO3eMbwOmI=";

  it("refuses unsafe inputs before templating", () => {
    expect(() => renderInstallScript("https://hub.example.com/'; rm -rf /; '", key, { insecure: false })).toThrow();
    expect(() => renderInstallScript("https://hub.example.com\nevil", key, { insecure: false })).toThrow();
    expect(() => renderInstallScript("https://hub example.com", key, { insecure: false })).toThrow();
    expect(() =>
      renderInstallScript("https://hub.example.com", `${key.slice(0, 42)}'=`, { insecure: false }),
    ).toThrow();
    expect(() => renderInstallScript("https://hub.example.com", key.slice(0, 40), { insecure: false })).toThrow();
    expect(() => renderInstallScript("http://hub.example.com", key, { insecure: false })).toThrow(/non-https/);
  });

  it("is https-only by default and allows http (with a loud warning) only for a non-production hub", () => {
    const https = renderInstallScript("https://hub.example.com", key, { insecure: false });
    expect(https).toContain("PROTO='=https'");
    expect(https).not.toContain("=https,http");
    const http = renderInstallScript("http://hub.local:8787", key, { insecure: true });
    expect(http).toContain("PROTO='=https,http'");
    expect(http).toContain("WARNING: this hub is served over plain HTTP");
  });

  const opensslOk = (() => {
    try {
      return (
        spawnSync("openssl", ["pkeyutl", "-help"], { encoding: "utf8" }).stderr.includes("-rawin") &&
        spawnSync("curl", ["--version"]).status === 0
      );
    } catch {
      return false;
    }
  })();

  it.skipIf(!opensslOk)(
    "installs a validly signed binary and refuses a tampered one (end to end)",
    async () => {
      const target = targetFor(
        process.platform === "darwin" ? "macos" : "linux",
        process.arch === "arm64" ? "aarch64" : "x86_64",
      );
      if (!target) return;
      const work = mkdtempSync(join(tmpdir(), "ow-e2e-"));
      execFileSync("openssl", ["genpkey", "-algorithm", "ed25519", "-out", join(work, "k.pem")]);
      const der = execFileSync("openssl", ["pkey", "-in", join(work, "k.pem"), "-pubout", "-outform", "DER"]);
      const pubB64 = der.subarray(der.length - 32).toString("base64");
      const binary = `#!/bin/sh\necho "$@" > "$OW_OUT"\n`;
      const sha = createHash("sha256").update(binary).digest("hex");
      const sign = (version: string, shaHex: string) => {
        writeFileSync(join(work, "stmt"), `overwatchd-release-v1\n${version}\n${target}\n${shaHex}\n`);
        execFileSync("openssl", [
          "pkeyutl",
          "-sign",
          "-inkey",
          join(work, "k.pem"),
          "-rawin",
          "-in",
          join(work, "stmt"),
          "-out",
          join(work, "sig.bin"),
        ]);
        return readFileSync(join(work, "sig.bin")).toString("base64");
      };
      const mirror = (served: string, signature: string) => {
        const dir = mkdtempSync(join(tmpdir(), "ow-rel-"));
        mkdirSync(join(dir, "0.2.0"));
        writeFileSync(join(dir, "0.2.0", `overwatchd-${target}`), served);
        writeFileSync(join(dir, "0.2.0", `overwatchd-${target}.sig`), `${signature}\n`);
        writeFileSync(
          join(dir, "0.2.0", "manifest.json"),
          JSON.stringify({ version: "0.2.0", targets: { [target]: { file: `overwatchd-${target}`, sha256: sha } } }),
        );
        return dir;
      };
      const freePort = await new Promise<number>((resolve) => {
        const s = net.createServer().listen(0, "127.0.0.1", () => {
          const a = s.address();
          s.close(() => resolve(typeof a === "object" && a ? a.port : 0));
        });
      });
      const run = async (served: string) => {
        const out = join(work, `out-${Math.random()}`);
        const { app } = await makeApp({
          env: {
            ...baseEnv,
            PUBLIC_URL: `http://127.0.0.1:${freePort}`,
            DAEMON_RELEASES_DIR: mirror(served, sign("0.2.0", sha)),
          },
          overrides: { releasePubkey: pubB64 },
        });
        await app.listen({ port: freePort, host: "127.0.0.1" });
        const script = join(work, "install.sh");
        writeFileSync(script, (await app.inject({ method: "GET", url: "/install.sh" })).body);
        chmodSync(script, 0o755);
        const res = await runAsync("sh", [script, "--roles", "pi,k3s"], { ...process.env, OW_OUT: out });
        await app.close();
        return { res, out };
      };
      const good = await run(binary);
      expect(good.res.status, good.res.stderr).toBe(0);
      expect(good.res.stderr).toContain("WARNING: this hub is served over plain HTTP");
      expect(readFileSync(good.out, "utf8").trim()).toBe(
        `install --hub http://127.0.0.1:${freePort} --roles pi,k3s --start`,
      );
      const bad = await run(`${binary}# tampered\n`);
      expect(bad.res.status).not.toBe(0);
      expect(bad.res.stderr).toMatch(/signature verification FAILED/);
    },
    30_000,
  );
});

describe("late or duplicate execute requests never rewrite a plan they do not own", () => {
  it("a second execute queued behind a successful run leaves the plan succeeded", async () => {
    const { plan, execute, app } = await setup({}, { ...fullEnv, OVERWATCH_DRY_RUN: "false" }, { executeWaitMs: 40 });
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    const [a, b] = await Promise.all([
      execute(p.id, { confirmation: "budget" }),
      execute(p.id, { confirmation: "budget" }),
    ]);
    expect([a.statusCode, b.statusCode].every((c) => c === 200 || c === 409)).toBe(true);
    let status = "";
    for (let i = 0; i < 100; i++) {
      status = Plan.parse((await app.inject({ method: "GET", url: `/api/actions/plans/${p.id}` })).json()).status;
      if (status !== "executing" && status !== "planned") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 100)); // let the queued second request settle
    const final = Plan.parse((await app.inject({ method: "GET", url: `/api/actions/plans/${p.id}` })).json());
    expect(final.status).toBe("succeeded");
  });

  it("failPlan only fails an execution in progress", async () => {
    const { plan, execute, db } = await setup();
    const p = Plan.parse((await plan("community-scripts.launch", launch)).json());
    expect((await execute(p.id, { confirmation: "budget" })).statusCode).toBe(200);
    failPlan(db, p.id, "late error", new Date());
    const row = db.select().from(actionPlans).where(eq(actionPlans.id, p.id)).get();
    expect(row?.status).toBe("dry-run-complete");
  });
});

describe("OPNsense with a least-privilege API user", () => {
  it("uses snake_case paths and stays healthy when firmware status is denied", async () => {
    const seen: string[] = [];
    const f = fakeFetch((c) => {
      const path = new URL(c.url).pathname;
      seen.push(path);
      if (path === "/api/core/firmware/status") return { status: 403, body: { message: "Forbidden" } };
      if (path === "/api/routes/gateway/status") return { body: { items: [] } };
      if (path === "/api/diagnostics/interface/get_interface_statistics") return { body: { statistics: {} } };
      if (path === "/api/diagnostics/system/system_information") return { body: { name: "opnsense" } };
      return { body: { rows: [] } };
    });
    const { app, runtimes } = await makeApp({ env: fullEnv, fetch: f.fn });
    await runtimes.find((r) => r.id === "opnsense")?.poll();
    const res = await app.inject({ method: "GET", url: "/api/integrations/opnsense" });
    expect(res.statusCode, res.body).toBe(200);
    const detail = res.json();
    expect(detail.status.status, JSON.stringify(detail.status)).toBe("ok");
    expect(detail.snapshot.data.firmware.status).toBe("unavailable");
    expect(seen.filter((p) => /[A-Z]/.test(p))).toEqual([]);
    expect(detail.snapshot.data.caddy.sites).toEqual([]);
  });

  it("does not report a Caddy it may not read as one without sites", async () => {
    const f = fakeFetch((c) => {
      const path = new URL(c.url).pathname;
      if (path === "/api/caddy/reverse_proxy/search_access_list") return { status: 403, body: {} };
      if (path === "/api/routes/gateway/status") return { body: { items: [] } };
      if (path === "/api/diagnostics/interface/get_interface_statistics") return { body: { statistics: {} } };
      if (path === "/api/diagnostics/system/system_information") return { body: { name: "opnsense" } };
      return { body: { rows: [] } };
    });
    const { app, runtimes } = await makeApp({ env: fullEnv, fetch: f.fn });
    await runtimes.find((r) => r.id === "opnsense")?.poll();
    const detail = (await app.inject({ method: "GET", url: "/api/integrations/opnsense" })).json();
    expect(detail.status.status).toBe("ok");
    expect(detail.snapshot.data.caddy).toMatchObject({ domains: [], subdomains: [], handles: [], accessLists: [] });
    expect(detail.snapshot.data.caddy).not.toHaveProperty("sites");
  });
});

describe("mDNS advertisement under a restrictive sandbox", () => {
  it("is skipped with a warning instead of crashing when interfaces cannot be listed", async () => {
    const { advertiseHub } = await import("../src/mdns.ts");
    const warnings: string[] = [];
    const stop = advertiseHub({ port: 1, publicUrl: "https://hub.test", warn: (m) => warnings.push(m) }, () => {
      throw new Error("uv_interface_addresses returned Unknown system error 97");
    });
    stop();
    expect(warnings[0]).toMatch(/mDNS advertisement disabled: cannot list network interfaces/);
  });
});
