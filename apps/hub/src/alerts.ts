import { lt } from "drizzle-orm";
import type { AttentionItem, Severity } from "@overwatch/protocol";
import type { Db } from "./db/client.ts";
import { alertState } from "./db/schema.ts";
import type { Notification } from "./homeassistant.ts";

type State = typeof alertState.$inferSelect;

const RANK: Record<Severity, number> = { critical: 0, warn: 1, info: 2 };
// An item that clears and returns within this window is flapping: it does not alert again.
export const REALERT_AFTER_MS = 6 * 3_600_000;
// An item must be present this long before it alerts, so short-lived states (a pod starting, one failed poll) stay
// quiet.
export const SETTLE_MS = 3 * 60_000;
// Cleared items are forgotten after this.
const FORGET_AFTER_MS = 30 * 86_400_000;
const LISTED = 3;

export const atLeast = (s: Severity, min: Severity) => RANK[s] <= RANK[min];

// Shown on the dashboard but never pushed: a failed agent job is routine (a red test run), not a page (owner, 2026-12-17).
// A long CI run is usually a slow build or a hung job the dashboard shows; only a stuck queue is worth a push.
const DASHBOARD_ONLY = new Set(["agent-job-failed", "ci-running-long"]);
// Pushed whatever the severity threshold: not urgent, but exactly what the phone is for. A pairing code expires in an hour.
const ALWAYS_PUSH = new Set(["printer3d-finished", "pairing-pending"]);

/** The identity an alert is tracked by: the item's group when it has one (e.g. a workload's pods), else its id. */
export const alertKey = (i: AttentionItem): string => i.group ?? i.id;

/** A summarizing item alerts per part: the fourth open site is news, even while the first three are known. */
const split = (i: AttentionItem): AttentionItem[] =>
  i.parts?.map((p) => ({ ...i, ...p, id: `${i.id}:${p.id}`, parts: undefined })) ?? [i];

/** Items keyed for alerting; of several with one key the most severe stands for the group. */
export function keyed(items: AttentionItem[]): AttentionItem[] {
  const out = new Map<string, AttentionItem>();
  for (const i of items) {
    const id = alertKey(i);
    const prev = out.get(id);
    if (!prev || RANK[i.severity] < RANK[prev.severity]) out.set(id, { ...i, id });
  }
  return [...out.values()];
}

/**
 * Which current items to send now, and the state rows to write whether or not the send succeeds.
 * An item is due once it has been present for SETTLE_MS and was not sent yet (new, an earlier send failed, or it came
 * back after being gone for REALERT_AFTER_MS), or when it escalated since it was sent.
 */
export function planAlerts(
  items: AttentionItem[],
  states: State[],
  now: Date,
): { due: AttentionItem[]; rows: State[] } {
  const byId = new Map(states.map((s) => [s.itemId, s]));
  const current = new Set(items.map((i) => i.id));
  const due: AttentionItem[] = [];
  const rows: State[] = [];
  for (const item of items) {
    const s = byId.get(item.id);
    const back = s?.clearedAt ? now.getTime() - s.clearedAt.getTime() >= REALERT_AFTER_MS : false;
    // A returning item starts over: what was sent before no longer counts.
    const prev = s && !back ? s : null;
    // The settle wait starts again whenever the item was gone, even briefly, so a repeated blip stays quiet.
    const firstSeenAt = s && !s.clearedAt ? s.firstSeenAt : now;
    const settled = now.getTime() - firstSeenAt.getTime() >= SETTLE_MS;
    const escalated = prev?.notifiedSeverity ? RANK[item.severity] < RANK[prev.notifiedSeverity] : false;
    if ((settled && !prev?.notifiedAt) || escalated) due.push(item);
    rows.push({
      itemId: item.id,
      severity: item.severity,
      firstSeenAt,
      lastSeenAt: now,
      notifiedAt: prev?.notifiedAt ?? null,
      notifiedSeverity: prev?.notifiedSeverity ?? null,
      clearedAt: null,
    });
  }
  for (const s of states) {
    if (!current.has(s.itemId) && !s.clearedAt) rows.push({ ...s, clearedAt: now });
  }
  return { due, rows };
}

/** One notification for everything due: the item itself when alone, a summary pointing at the Overview otherwise. */
export function compose(due: AttentionItem[], publicUrl: string, now: Date): Notification | null {
  const [first] = due;
  if (!first) return null;
  if (due.length === 1)
    return { title: first.title, message: first.detail, url: `${publicUrl}${first.source.href}`, tag: first.id };
  const titles = due.slice(0, LISTED).map((i) => i.title);
  const more = due.length > LISTED ? ` and ${due.length - LISTED} more` : "";
  return {
    title: `${due.length} items need attention`,
    message: `${titles.join("; ")}${more}`,
    url: `${publicUrl}/`,
    // Unique, so a later summary does not replace an unread one on the phone.
    tag: `overwatch-summary-${now.getTime()}`,
  };
}

export type AlertStatus = {
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastRunAt: string | null;
};

/** One alert cycle: plan, send at most one notification, then record what was sent. */
export async function runAlerts(deps: {
  db: Db;
  now: Date;
  items: AttentionItem[];
  minSeverity: Severity;
  publicUrl: string;
  send: (n: Notification) => Promise<void>;
  status: AlertStatus;
}): Promise<void> {
  const { db, now, status } = deps;
  status.lastRunAt = now.toISOString();
  const items = keyed(
    deps.items
      .flatMap(split)
      .filter((i) => !DASHBOARD_ONLY.has(i.kind) && (ALWAYS_PUSH.has(i.kind) || atLeast(i.severity, deps.minSeverity))),
  );
  const { due, rows } = planAlerts(items, db.select().from(alertState).all(), now);
  const note = compose(due, deps.publicUrl, now);
  let sent = false;
  if (note) {
    try {
      await deps.send(note);
      sent = true;
      status.lastSentAt = now.toISOString();
      status.lastError = null;
    } catch (e) {
      // Not marked as sent, so the next cycle tries again.
      status.lastError = e instanceof Error ? e.message : String(e);
      status.lastErrorAt = now.toISOString();
    }
  }
  const dueIds = new Set(due.map((i) => i.id));
  db.transaction((tx) => {
    for (const r of rows) {
      const row = sent && dueIds.has(r.itemId) ? { ...r, notifiedAt: now, notifiedSeverity: r.severity } : r;
      tx.insert(alertState).values(row).onConflictDoUpdate({ target: alertState.itemId, set: row }).run();
    }
    tx.delete(alertState)
      .where(lt(alertState.clearedAt, new Date(now.getTime() - FORGET_AFTER_MS)))
      .run();
  });
}

export type Alerts = {
  config: { service: string; minSeverity: Severity };
  status: AlertStatus;
  /** One cycle now; overlapping calls are skipped. */
  run(): Promise<void>;
  sendTest(): Promise<void>;
};

export function createAlerts(deps: {
  db: Db;
  now: () => Date;
  publicUrl: string;
  config: { service: string; minSeverity: Severity };
  notify: (service: string, n: Notification) => Promise<void>;
  attention: () => AttentionItem[];
  log: (message: string) => void;
}): Alerts {
  const status: AlertStatus = { lastSentAt: null, lastError: null, lastErrorAt: null, lastRunAt: null };
  const send = (n: Notification) => deps.notify(deps.config.service, n);
  let running = false;
  return {
    config: deps.config,
    status,
    async run() {
      if (running) return;
      running = true;
      const before = status.lastError;
      try {
        await runAlerts({
          db: deps.db,
          now: deps.now(),
          items: deps.attention(),
          minSeverity: deps.config.minSeverity,
          publicUrl: deps.publicUrl,
          send,
          status,
        });
      } catch (e) {
        status.lastError = e instanceof Error ? e.message : String(e);
        status.lastErrorAt = deps.now().toISOString();
      } finally {
        running = false;
        // Logged on change only, so a lasting failure does not fill the log every minute.
        if (status.lastError !== before)
          deps.log(status.lastError ? `phone alerts failing: ${status.lastError}` : "phone alerts recovered");
      }
    },
    async sendTest() {
      await send({
        title: "Overwatch test notification",
        message: "Phone alerts work. New Attention items arrive like this.",
        url: `${deps.publicUrl}/settings`,
        tag: "overwatch-test",
      });
      // A delivered test proves the channel works again, even when no alert is due to show it.
      if (status.lastError) {
        status.lastError = null;
        deps.log("phone alerts recovered");
      }
    },
  };
}

/** Dashboard-only item for a failing alert channel (it cannot be sent through the channel it is about). */
export function alertsFailingItem(a: Alerts | null | undefined): AttentionItem[] {
  if (!a?.status.lastError) return [];
  return [
    {
      id: "alerts-failing",
      severity: "warn",
      kind: "alerts",
      title: "Phone alerts are failing",
      detail: `notify.${a.config.service}: ${a.status.lastError}`,
      source: { type: "integration", id: "alerts", href: "/settings" },
    },
  ];
}
