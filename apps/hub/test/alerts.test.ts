import { describe, expect, it } from "vitest";
import type { AttentionItem, Severity } from "@overwatch/protocol";
import {
  alertsFailingItem,
  compose,
  createAlerts,
  planAlerts,
  REALERT_AFTER_MS,
  runAlerts,
  SETTLE_MS,
  type AlertStatus,
} from "../src/alerts.ts";
import { openDb, migrateDb } from "../src/db/client.ts";
import { alertState } from "../src/db/schema.ts";
import { parseEnv } from "../src/env.ts";
import { sortAttention } from "../src/attention.ts";
import { workloadOf } from "../src/integrations/k3s/index.ts";
import { createHomeAssistant, type Notification } from "../src/homeassistant.ts";
import { baseEnv, fakeFetch, makeApp, migrationsDir } from "./helpers.ts";

const t0 = new Date("2026-12-17T12:00:00Z");
const at = (min: number) => new Date(t0.getTime() + min * 60_000);
const item = (id: string, severity: Severity = "warn"): AttentionItem => ({
  id,
  severity,
  kind: "test",
  title: `Title ${id}`,
  detail: `Detail ${id}`,
  source: { type: "integration", id: "x", href: `/items/${id}` },
});

function harness() {
  const { db } = openDb(":memory:");
  migrateDb(db, migrationsDir);
  const sent: Notification[] = [];
  let fail = false;
  const status: AlertStatus = { lastSentAt: null, lastError: null, lastErrorAt: null, lastRunAt: null };
  const cycle = (now: Date, items: AttentionItem[], minSeverity: Severity = "warn") =>
    runAlerts({
      db,
      now,
      items,
      minSeverity,
      publicUrl: "https://overwatch.test",
      status,
      send: async (n) => {
        if (fail) throw new Error("HTTP 401");
        sent.push(n);
      },
    });
  return { db, sent, status, cycle, setFail: (f: boolean) => (fail = f) };
}

// Items alert once they have been present for SETTLE_MS; `later(n)` is n minutes after that.
const later = (min: number) => at(SETTLE_MS / 60_000 + min);

describe("phone alerts", () => {
  it("sends an item once it has settled, once, with its link and tag", async () => {
    const h = harness();
    await h.cycle(at(0), [item("a")]);
    expect(h.sent).toEqual([]);
    await h.cycle(later(0), [item("a")]);
    await h.cycle(later(1), [item("a")]);
    expect(h.sent).toEqual([
      { title: "Title a", message: "Detail a", url: "https://overwatch.test/items/a", tag: "a" },
    ]);
  });

  it("alerts for a new part of a summary while the others are already known", async () => {
    const h = harness();
    const part = (id: string) => ({ id, severity: "warn" as const, title: `${id} is open`, detail: `Fix ${id}` });
    const sites = (...ids: string[]) => [{ ...item("open"), parts: ids.map(part) }];
    await h.cycle(at(0), sites("a", "b"));
    await h.cycle(later(0), sites("a", "b"));
    await h.cycle(later(1), sites("a", "b", "c"));
    await h.cycle(later(10), sites("a", "b", "c"));
    await h.cycle(later(11), sites("b", "c"));
    expect(h.sent.map((n) => n.title)).toEqual(["2 items need attention", "c is open"]);
  });

  it("stays quiet about short-lived items, such as a pod whose name changes every cycle", async () => {
    const h = harness();
    for (let m = 0; m < 10; m++) await h.cycle(at(m), [item(`k3s-pod:default/web-${m}`)]);
    expect(h.sent).toEqual([]);
  });

  it("batches several items into one summary pointing at the Overview, so a first start does not flood", async () => {
    const h = harness();
    const items = [item("a"), item("b"), item("c"), item("d", "critical")];
    await h.cycle(at(0), items);
    await h.cycle(later(0), items);
    await h.cycle(later(5), [...items, item("e"), item("f")]);
    await h.cycle(later(10), [...items, item("e"), item("f")]);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toEqual({
      title: "4 items need attention",
      message: "Title a; Title b; Title c and 1 more",
      url: "https://overwatch.test/",
      tag: `overwatch-summary-${later(0).getTime()}`,
    });
    // A later summary gets its own tag, so it does not replace the first one unread.
    expect(h.sent[1]?.tag).not.toBe(h.sent[0]?.tag);
  });

  it("never pushes failed agent jobs, which stay on the dashboard", async () => {
    const h = harness();
    const job: AttentionItem = { ...item("job-failed:mbp:42", "critical"), kind: "agent-job-failed" };
    await h.cycle(at(0), [job]);
    await h.cycle(later(0), [job]);
    expect(h.sent).toEqual([]);
  });

  it("never pushes long-running CI runs, but pushes a stuck queue", async () => {
    const h = harness();
    const running: AttentionItem = { ...item("r", "warn"), kind: "ci-running-long" };
    const queued: AttentionItem = { ...item("q", "warn"), kind: "ci-queued-long" };
    await h.cycle(at(0), [running, queued]);
    await h.cycle(later(0), [running, queued]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.message).toBe(queued.detail);
  });

  it("ignores items below the threshold", async () => {
    const h = harness();
    const items = [item("i", "info"), item("c", "critical"), item("w", "warn")];
    await h.cycle(at(0), items, "critical");
    await h.cycle(later(0), items, "critical");
    expect(h.sent.map((n) => n.tag)).toEqual(["c"]);
  });

  it("retries after a failed send and records the error with its time", async () => {
    const h = harness();
    await h.cycle(at(0), [item("a")]);
    h.setFail(true);
    await h.cycle(later(0), [item("a")]);
    expect(h.sent).toEqual([]);
    expect(h.status).toMatchObject({ lastError: "HTTP 401", lastErrorAt: later(0).toISOString() });
    h.setFail(false);
    await h.cycle(later(1), [item("a")]);
    expect(h.sent.map((n) => n.tag)).toEqual(["a"]);
    expect(h.status).toMatchObject({ lastError: null, lastSentAt: later(1).toISOString() });
  });

  it("does not re-alert a flapping item, but does after it was gone for six hours", async () => {
    const h = harness();
    await h.cycle(at(0), [item("a")]);
    await h.cycle(later(0), [item("a")]);
    await h.cycle(later(1), []);
    await h.cycle(later(30), [item("a")]);
    expect(h.sent).toHaveLength(1);
    await h.cycle(later(31), []);
    const back = 31 + REALERT_AFTER_MS / 60_000;
    await h.cycle(later(back), [item("a")]);
    await h.cycle(later(back + SETTLE_MS / 60_000), [item("a")]);
    expect(h.sent).toHaveLength(2);
  });

  it("restarts the settle wait for an unsent item that blips again", async () => {
    const h = harness();
    await h.cycle(at(0), [item("x")]);
    await h.cycle(at(1), []);
    await h.cycle(at(30), [item("x")]);
    await h.cycle(at(31), []);
    expect(h.sent).toEqual([]);
  });

  it("alerts once for a crash-looping workload, and separately for another workload in the same namespace", async () => {
    const h = harness();
    const pod = (workload: string, run: number): AttentionItem => ({
      ...item(`k3s-pod:batch/${workload}-${run}`),
      kind: "k3s-pod-not-ready",
      group: `k3s-workload:batch/${workload}`,
    });
    // Each failed pod lasts about one 5-minute schedule, long enough to settle on its own.
    for (let m = 0; m <= 60; m += 1) await h.cycle(at(m), [pod("backup", Math.floor(m / 5))]);
    for (let m = 61; m <= 70; m += 1) await h.cycle(at(m), [pod("backup", 99), pod("report", 1)]);
    expect(h.sent.map((n) => n.tag)).toEqual(["k3s-workload:batch/backup", "k3s-workload:batch/report"]);
  });

  it("still re-alerts a returning item when that first send fails", async () => {
    const h = harness();
    await h.cycle(at(0), [item("a")]);
    await h.cycle(later(0), [item("a")]);
    await h.cycle(later(1), []);
    const back = 1 + REALERT_AFTER_MS / 60_000;
    await h.cycle(later(back), [item("a")]);
    h.setFail(true);
    await h.cycle(later(back + 3), [item("a")]);
    h.setFail(false);
    await h.cycle(later(back + 4), [item("a")]);
    expect(h.sent).toHaveLength(2);
  });

  it("alerts again when an item escalates, not when it calms down", async () => {
    const h = harness();
    await h.cycle(at(0), [item("a", "warn")]);
    await h.cycle(later(0), [item("a", "warn")]);
    await h.cycle(later(1), [item("a", "critical")]);
    await h.cycle(later(2), [item("a", "warn")]);
    await h.cycle(later(3), [item("a", "critical")]);
    expect(h.sent).toHaveLength(2);
  });

  it("forgets items that have been cleared for a month", async () => {
    const h = harness();
    await h.cycle(at(0), [item("a")]);
    await h.cycle(at(1), []);
    await h.cycle(at(1 + 31 * 24 * 60), []);
    expect(h.db.select().from(alertState).all()).toEqual([]);
  });
});

describe("planAlerts and compose", () => {
  it("marks gone items cleared without touching ones already cleared", () => {
    const row = (itemId: string, clearedAt: Date | null) => ({
      itemId,
      severity: "warn" as const,
      firstSeenAt: t0,
      lastSeenAt: t0,
      notifiedAt: t0,
      notifiedSeverity: "warn" as const,
      clearedAt,
    });
    const { due, rows } = planAlerts([], [row("gone", null), row("old", t0)], at(5));
    expect(due).toEqual([]);
    expect(rows).toEqual([{ ...row("gone", null), clearedAt: at(5) }]);
  });

  it("composes nothing when nothing is due", () => {
    expect(compose([], "https://x", t0)).toBeNull();
  });
});

describe("Home Assistant client", () => {
  it("posts to notify.<service> with a bearer token and the tap target", async () => {
    const f = fakeFetch(() => ({ body: [] }));
    const headers: Record<string, string>[] = [];
    const ha = createHomeAssistant({
      url: "http://ha.test:8123/",
      token: "tok",
      fetch: async (url, init) => {
        headers.push(init.headers);
        return f.fn(url, init);
      },
    });
    await ha.notify("phone", { title: "T", message: "M", url: "https://o.test/x", tag: "x" });
    expect(f.calls[0]?.url).toBe("http://ha.test:8123/api/services/notify/phone");
    expect(headers[0]?.authorization).toBe("Bearer tok");
    expect(JSON.parse(f.calls[0]?.body ?? "")).toEqual({
      title: "T",
      message: "M",
      data: { clickAction: "https://o.test/x", url: "https://o.test/x", tag: "x", group: "overwatch" },
    });
  });

  it("surfaces an HTTP error", async () => {
    const f = fakeFetch(() => ({ status: 401, body: { message: "unauthorized" } }));
    const ha = createHomeAssistant({ url: "http://ha.test:8123", token: "bad", fetch: f.fn });
    await expect(ha.notify("phone", { title: "T", message: "M", url: "u", tag: "t" })).rejects.toThrow("HTTP 401");
  });
});

describe("alert config and routes", () => {
  it("is off without config, names what is missing when partial, and validates the service name", () => {
    expect(parseEnv(baseEnv).alerts).toBeNull();
    const partial = parseEnv({ ...baseEnv, HA_URL: "http://ha.test:8123" });
    expect(partial.alerts).toBeNull();
    expect(partial.partial.alerts).toEqual(["HA_TOKEN", "ALERT_NOTIFY_SERVICE"]);
    const full = parseEnv({ ...baseEnv, HA_URL: "http://ha.test:8123/", HA_TOKEN: "t", ALERT_NOTIFY_SERVICE: "phone" });
    expect(full.alerts).toEqual({ haUrl: "http://ha.test:8123", haToken: "t", service: "phone", minSeverity: "warn" });
    expect(() => parseEnv({ ...baseEnv, ALERT_NOTIFY_SERVICE: "../x" })).toThrow(/ALERT_NOTIFY_SERVICE/);
  });

  it("reports status and refuses a test when unconfigured", async () => {
    const { app } = await makeApp({ env: { ...baseEnv, HA_URL: "http://ha.test:8123" } });
    const res = await app.inject({ method: "GET", url: "/api/alerts" });
    expect(res.json()).toMatchObject({ configured: false, missing: ["HA_TOKEN", "ALERT_NOTIFY_SERVICE"] });
    expect((await app.inject({ method: "POST", url: "/api/alerts/test" })).statusCode).toBe(409);
    await app.close();
  });

  it("sends a test notification and reports Home Assistant failures as 502", async () => {
    const sent: Notification[] = [];
    const logs: string[] = [];
    let fail = false;
    const { db } = openDb(":memory:");
    migrateDb(db, migrationsDir);
    const alerts = createAlerts({
      db,
      now: () => t0,
      publicUrl: "https://overwatch.test",
      config: { service: "phone", minSeverity: "warn" },
      notify: async (_s, n) => {
        if (fail) throw new Error("HTTP 401");
        sent.push(n);
      },
      attention: () => [],
      log: (m) => logs.push(m),
    });
    const { app } = await makeApp({ overrides: { alerts } });
    const ok = await app.inject({ method: "POST", url: "/api/alerts/test" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ configured: true, service: "phone" });
    expect(sent[0]?.url).toBe("https://overwatch.test/settings");
    fail = true;
    const bad = await app.inject({ method: "POST", url: "/api/alerts/test" });
    expect(bad.statusCode).toBe(502);
    expect(bad.json().message).toContain("HTTP 401");
    await app.close();
  });
});

describe("a failing alert channel", () => {
  it("logs only when it starts or stops failing, and shows on the dashboard meanwhile", async () => {
    const { db } = openDb(":memory:");
    migrateDb(db, migrationsDir);
    const logs: string[] = [];
    let clock = t0;
    let fail = true;
    const alerts = createAlerts({
      db,
      now: () => clock,
      publicUrl: "https://overwatch.test",
      config: { service: "phone", minSeverity: "warn" },
      notify: async () => {
        if (fail) throw new Error("HTTP 401");
      },
      attention: () => [item("a")],
      log: (m) => logs.push(m),
    });
    for (let m = 0; m <= 6; m++) {
      clock = at(m);
      await alerts.run();
    }
    expect(logs).toEqual(["phone alerts failing: HTTP 401"]);
    expect(alertsFailingItem(alerts)).toMatchObject([
      { id: "alerts-failing", severity: "warn", detail: "notify.phone: HTTP 401", source: { href: "/settings" } },
    ]);

    const { app } = await makeApp({ overrides: { alerts } });
    const overview = await app.inject({ method: "GET", url: "/api/overview" });
    expect(overview.json().attention[0]).toMatchObject({ id: "alerts-failing" });
    await app.close();

    fail = false;
    clock = at(7);
    await alerts.run();
    expect(logs).toEqual(["phone alerts failing: HTTP 401", "phone alerts recovered"]);
    expect(alertsFailingItem(alerts)).toEqual([]);
  });

  it("clears the error after a delivered test even when no alert is due, and keeps critical items first", async () => {
    const { db } = openDb(":memory:");
    migrateDb(db, migrationsDir);
    const logs: string[] = [];
    let fail = true;
    const alerts = createAlerts({
      db,
      now: () => t0,
      publicUrl: "https://overwatch.test",
      config: { service: "phone", minSeverity: "warn" },
      notify: async () => {
        if (fail) throw new Error("HTTP 401");
      },
      attention: () => [],
      log: (m) => logs.push(m),
    });
    await alerts.sendTest().catch(() => undefined);
    alerts.status.lastError = "HTTP 401";
    expect(sortAttention([...alertsFailingItem(alerts), item("c", "critical")]).map((i) => i.id)).toEqual([
      "c",
      "alerts-failing",
    ]);
    fail = false;
    await alerts.sendTest();
    expect(alerts.status.lastError).toBeNull();
    expect(logs).toEqual(["phone alerts recovered"]);
  });
});

describe("workloadOf", () => {
  it("names the Deployment or CronJob behind a pod, so its alerts survive new pod names", () => {
    const own = (kind: string, name: string) => ({ ownerReferences: [{ kind, name, controller: true }] });
    expect(workloadOf({ ...own("ReplicaSet", "web-7c9f8d6b54"), labels: { "pod-template-hash": "7c9f8d6b54" } })).toBe(
      "web",
    );
    // The label is exact; without it the hash is recognised by shape, including a short one only by the label.
    expect(workloadOf({ ...own("ReplicaSet", "api-x2b4"), labels: { "pod-template-hash": "x2b4" } })).toBe("api");
    expect(workloadOf(own("ReplicaSet", "web-7c9f8d6b54"))).toBe("web");
    expect(workloadOf(own("Job", "backup-29437260"))).toBe("backup");
    expect(workloadOf(own("Job", "migrate"))).toBe("migrate");
    expect(workloadOf(own("StatefulSet", "postgres"))).toBe("postgres");
    expect(
      workloadOf({
        ownerReferences: [
          { kind: "Other", name: "x" },
          { kind: "StatefulSet", name: "db", controller: true },
        ],
      }),
    ).toBe("db");
    expect(workloadOf({})).toBeNull();
  });
});
