import { eq } from "drizzle-orm";
import { IntegrationSnapshot, type IntegrationStatus } from "@overwatch/protocol";
import type { Db } from "../db/client.ts";
import { integrationSnapshots } from "../db/schema.ts";
import { parseJson } from "../json.ts";

type Row = typeof integrationSnapshots.$inferSelect;

export function saveOk(db: Db, snap: IntegrationSnapshot, at: Date): void {
  const row = { id: snap.id, status: "ok", data: JSON.stringify(snap), lastPollAt: at, lastError: null, reason: null };
  db.insert(integrationSnapshots).values(row).onConflictDoUpdate({ target: integrationSnapshots.id, set: row }).run();
}

export function saveError(db: Db, id: string, error: string, at: Date): void {
  db.insert(integrationSnapshots)
    .values({ id, status: "error", lastPollAt: at, lastError: error })
    .onConflictDoUpdate({ target: integrationSnapshots.id, set: { status: "error", lastPollAt: at, lastError: error } })
    .run();
}

export function saveNotConfigured(db: Db, id: string, reason: string): void {
  const row = { id, status: "not-configured", data: null, lastPollAt: null, lastError: null, reason };
  db.insert(integrationSnapshots).values(row).onConflictDoUpdate({ target: integrationSnapshots.id, set: row }).run();
}

export function readRow(db: Db, id: string): Row | undefined {
  return db.select().from(integrationSnapshots).where(eq(integrationSnapshots.id, id)).get();
}

export function readSnapshot(db: Db, id: string): IntegrationSnapshot | null {
  const row = readRow(db, id);
  return row?.data ? parseJson(row.data, IntegrationSnapshot) : null;
}

export function rowToStatus(
  row: Row | undefined,
  meta: { id: IntegrationStatus["id"]; name: string; pollIntervalSec: number },
): IntegrationStatus {
  const status = row?.status === "ok" || row?.status === "error" ? row.status : "not-configured";
  return {
    ...meta,
    status,
    lastPollAt: row?.lastPollAt?.toISOString() ?? null,
    lastError: row?.lastError ?? null,
    reason: row?.reason ?? (row ? null : "not started"),
  };
}
