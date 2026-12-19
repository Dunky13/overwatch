import { randomUUID } from "node:crypto";
import { and, count, desc, eq, gt, lt } from "drizzle-orm";
import { z } from "zod";
import { HostInfo, HostRole, type PairRequest, type PairStatus, type PairingView } from "@overwatch/protocol";
import type { Db } from "./db/client.ts";
import { hosts, pairings } from "./db/schema.ts";
import { assertExecutorAllowed, createHost, mintToken } from "./integrations/daemons/hosts.ts";
import { hashesEqual, hashToken } from "./integrations/daemons/tokens.ts";
import { parseJson } from "./json.ts";

export const PAIRING_TTL_MS = 3600_000;
export const MAX_PENDING = 20;
export const MAX_PER_IP_PER_HOUR = 10;

export class PairingError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 429,
  ) {
    super(message);
  }
}

const Roles = z.array(HostRole);

// Marks stale pending pairings expired (so counts and lists stay honest).
function sweep(db: Db, now: Date): void {
  db.update(pairings)
    .set({ status: "expired" })
    .where(and(eq(pairings.status, "pending"), lt(pairings.expiresAt, now)))
    .run();
}

export function createPairing(db: Db, req: PairRequest, sourceIp: string, now: Date): string {
  sweep(db, now);
  const recent =
    db
      .select({ n: count() })
      .from(pairings)
      .where(and(eq(pairings.sourceIp, sourceIp), gt(pairings.createdAt, new Date(now.getTime() - 3600_000))))
      .get()?.n ?? 0;
  if (recent >= MAX_PER_IP_PER_HOUR) throw new PairingError("too many pairing requests from this address", 429);
  const pending = db.select({ n: count() }).from(pairings).where(eq(pairings.status, "pending")).get()?.n ?? 0;
  if (pending >= MAX_PENDING) throw new PairingError("too many pairings are waiting for approval", 429);
  const id = randomUUID();
  db.insert(pairings)
    .values({
      id,
      secretHash: hashToken(req.secret),
      code: req.code,
      hostInfo: JSON.stringify(req.host),
      sourceIp,
      status: "pending",
      createdAt: now,
      expiresAt: new Date(now.getTime() + PAIRING_TTL_MS),
    })
    .run();
  return id;
}

// The daemon's poll. A wrong secret looks like an unknown id. The host token is minted here, at
// delivery, exactly once; afterwards the pairing reads as expired.
export function pollPairing(db: Db, id: string, secret: string, hubUrl: string, now: Date): PairStatus {
  sweep(db, now);
  const row = db.select().from(pairings).where(eq(pairings.id, id)).get();
  if (!row || !hashesEqual(row.secretHash, hashToken(secret))) throw new PairingError("no such pairing", 404);
  if (row.status === "pending") return { status: "pending" };
  if (row.status === "rejected") return { status: "rejected" };
  if (row.status === "approved" && row.hostId) {
    const claimed = db
      .update(pairings)
      .set({ status: "delivered" })
      .where(and(eq(pairings.id, id), eq(pairings.status, "approved")))
      .run();
    if (claimed.changes === 1) return { status: "approved", token: mintToken(db, row.hostId, now), hubUrl };
  }
  return { status: "expired" };
}

function uniqueName(db: Db, hostname: string): string {
  const base =
    hostname
      .toLowerCase()
      .split(".")[0]
      ?.replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 55) || "host";
  const taken = new Set(
    db
      .select({ name: hosts.name })
      .from(hosts)
      .all()
      .map((h) => h.name),
  );
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    if (!taken.has(name)) return name;
  }
}

export function toView(row: typeof pairings.$inferSelect, now: Date): PairingView {
  const info = parseJson(row.hostInfo, HostInfo);
  return {
    id: row.id,
    code: row.code,
    hostname: info.hostname,
    os: info.os,
    osVersion: info.osVersion,
    arch: info.arch,
    model: info.model,
    sourceIp: row.sourceIp,
    suggestedRoles: info.roles,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    ageSec: Math.max(0, Math.round((now.getTime() - row.createdAt.getTime()) / 1000)),
  };
}

export function listPending(db: Db, now: Date): PairingView[] {
  sweep(db, now);
  return db
    .select()
    .from(pairings)
    .where(eq(pairings.status, "pending"))
    .orderBy(desc(pairings.createdAt))
    .all()
    .map((r) => toView(r, now));
}

function pendingRow(db: Db, id: string, now: Date) {
  sweep(db, now);
  const row = db.select().from(pairings).where(eq(pairings.id, id)).get();
  if (!row) throw new PairingError("no such pairing", 404);
  if (row.status !== "pending") throw new PairingError(`pairing is ${row.status}`, 409);
  return row;
}

export function approvePairing(
  db: Db,
  id: string,
  choice: { roles?: z.infer<typeof Roles> | undefined; executor?: boolean | undefined },
  now: Date,
) {
  const row = pendingRow(db, id, now);
  const info = parseJson(row.hostInfo, HostInfo);
  const chosen = choice.roles ?? info.roles;
  const executor = choice.executor ?? false;
  assertExecutorAllowed(chosen, executor);
  const name = uniqueName(db, info.hostname);
  return db.transaction(() => {
    const hostId = createHost(db, { name, roles: chosen, executor }, now);
    db.update(pairings)
      .set({ status: "approved", hostId, roles: JSON.stringify(chosen) })
      .where(eq(pairings.id, id))
      .run();
    return { hostId, name, roles: chosen, executor };
  });
}

export function rejectPairing(db: Db, id: string, now: Date): string {
  const row = pendingRow(db, id, now);
  db.update(pairings).set({ status: "rejected" }).where(eq(pairings.id, id)).run();
  return parseJson(row.hostInfo, HostInfo).hostname;
}
