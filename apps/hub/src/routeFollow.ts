import { desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { AlignFix, AlignGuest } from "@overwatch/protocol";
import { align } from "./actions/align.ts";
import { createPlan, executePlan } from "./actions/engine.ts";
import { type ActionContext, requireHttp } from "./actions/types.ts";
import { computeAlignment, ownHostnames, type Records, unapplied } from "./alignment.ts";
import { unpackSnapshots } from "./attention.ts";
import type { Db } from "./db/client.ts";
import { actionPlans, heldRoutes } from "./db/schema.ts";
import type { EventBus } from "./events.ts";
import { readRecords } from "./integrations/opnsense/index.ts";
import { readGuests, unnamed } from "./integrations/proxmox/index.ts";
import { readRow, readSnapshot } from "./integrations/store.ts";
import { parseJson } from "./json.ts";

export const ROUTE_OFF_AFTER_MS = 15 * 60_000;
const RETRY_MS = 15 * 60_000;
// Two missed polls: older than this says nothing about now.
const FRESH_MS = 3 * 60_000;
const ACTOR = "overwatch (routes follow containers)";
const PowerInput = z.object({ vmid: z.number(), op: z.string() });

/**
 * Makes Caddy routes follow their container: off once it has been stopped for a while (at once when Overwatch stopped
 * it), on again when it runs. Only routes it switched off itself come back, and never one of Overwatch or its login.
 */
export function createRouteFollower({
  db,
  ctx,
  bus,
  log,
}: {
  db: Db;
  ctx: ActionContext;
  bus: EventBus;
  log: (m: string, ok: boolean) => void;
}) {
  // In memory: after a hub restart a stopped container simply waits its fifteen minutes again.
  const stoppedSince = new Map<number, number>();
  let retryAt = 0;
  let busy = false;

  const stoppedHere = (vmid: number, since: number) => {
    const last = db
      .select()
      .from(actionPlans)
      .where(eq(actionPlans.actionId, "proxmox.power"))
      .orderBy(desc(actionPlans.createdAt))
      .limit(50)
      .all()
      .find((p) => p.status === "succeeded" && parseJson(p.input, PowerInput).vmid === vmid);
    return (
      last !== undefined &&
      parseJson(last.input, PowerInput).op === "shutdown" &&
      last.createdAt.getTime() > since - ROUTE_OFF_AFTER_MS
    );
  };

  const forget = (uuids: string[]) => db.delete(heldRoutes).where(inArray(heldRoutes.uuid, uuids)).run();

  /** What these records call for, given the containers that have been stopped long enough. */
  function decide(rec: Records, due: ReadonlySet<number>) {
    const { guests } = computeAlignment(rec, ctx.env.site.lanes, ownHostnames(ctx.env));
    const routes = new Map(rec.caddy.routes?.map((r) => [r.uuid, r]));
    const holds = db.select().from(heldRoutes).all();
    const held = new Set(holds.map((h) => h.uuid));
    const release: string[] = [];
    const taken: string[] = [];
    const confirmed: string[] = [];
    const on: string[] = [];
    for (const h of holds) {
      const r = routes.get(h.uuid);
      const there = rec.guests.find((g) => g.vmid === h.vmid);
      const row = guests.find((g) => g.vmid === h.vmid);
      const other = there && there.name !== h.name && there.name !== unnamed(there.type, there.vmid);
      // The container is gone or replaced: whatever has its ID now must not inherit the route.
      if (!r || !there || other) release.push(h.uuid);
      // The hub stopped halfway and the switch never happened: start over.
      else if (h.state === "switching" && r.on) release.push(h.uuid);
      else if (row?.status !== "running") {
        if (h.state === "off" && r.on) taken.push(h.uuid);
        // The hub stopped halfway, but the switch did happen.
        if (h.state === "switching") confirmed.push(h.uuid);
      }
      // Switched on by hand meanwhile, or the container answers on another address now: nothing to give back.
      else if (r.on || h.state === "owner" || !row.ip || !r.hosts.includes(row.ip)) release.push(h.uuid);
      else on.push(h.uuid);
    }
    // A held route that is on was switched on by hand: leave it until the container has run again.
    const off = guests
      .filter((g) => g.status === "stopped" && due.has(g.vmid))
      .flatMap((g) =>
        g.problems.flatMap((p): { uuid: string; guest: AlignGuest }[] =>
          p.fix?.kind === "route-off" && !held.has(p.fix.uuid) ? [{ uuid: p.fix.uuid, guest: g }] : [],
        ),
      );
    return { release, taken, confirmed, on, off };
  }

  async function tick(): Promise<void> {
    const now = ctx.now().getTime();
    const fresh = (id: string) => {
      const row = readRow(db, id);
      return row?.status === "ok" && now - (row.lastPollAt?.getTime() ?? 0) < FRESH_MS;
    };
    const { proxmox: pve, opnsense: opn } = unpackSnapshots(
      [readSnapshot(db, "proxmox"), readSnapshot(db, "opnsense")].filter((s) => s !== null),
    );
    if (!pve || !fresh("proxmox")) {
      stoppedSince.clear(); // nobody saw it stay stopped
      return;
    }
    const online = new Set(pve.nodes.filter((n) => n.status === "online").map((n) => n.node));
    const stopped = pve.guests.filter((g) => g.status === "stopped" && online.has(g.node)).map((g) => g.vmid);
    for (const vmid of stoppedSince.keys()) if (!stopped.includes(vmid)) stoppedSince.delete(vmid);
    for (const vmid of stopped) if (!stoppedSince.has(vmid)) stoppedSince.set(vmid, now);
    if (!opn?.caddy.routes || !fresh("opnsense")) return;

    const due = new Set(
      [...stoppedSince].flatMap(([vmid, since]) =>
        now - since >= ROUTE_OFF_AFTER_MS || stoppedHere(vmid, since) ? [vmid] : [],
      ),
    );
    const pending = unapplied(db).some((u) => u.service === "caddy");
    const seen = decide({ guests: pve.guests, ...opn }, due);
    if (Object.values(seen).every((list) => list.length === 0) && !pending) return;

    // The last poll may be minutes old: look again before touching anything.
    const [guests, records] = await Promise.all([
      readGuests(requireHttp(ctx, "proxmox")),
      readRecords(requireHttp(ctx, "opnsense")),
    ]);
    const { release, taken, confirmed, on, off } = decide({ guests, ...records }, due);
    forget(release);
    if (taken.length > 0) db.update(heldRoutes).set({ state: "owner" }).where(inArray(heldRoutes.uuid, taken)).run();
    if (confirmed.length > 0)
      db.update(heldRoutes).set({ state: "off" }).where(inArray(heldRoutes.uuid, confirmed)).run();
    if (now < retryAt) return;
    // A pending apply goes alone: next to a switch that keeps failing it would never have its turn.
    const fixes: AlignFix[] = pending
      ? [{ kind: "apply", service: "caddy" }]
      : [
          ...on.map((uuid) => ({ kind: "route-on" as const, uuid })),
          ...off.map(({ uuid }) => ({ kind: "route-off" as const, uuid })),
        ];
    if (fixes.length === 0) return;

    retryAt = now + RETRY_MS;
    const plan = await createPlan(db, align, { fixes }, ctx, ACTOR, bus);
    const switching = pending ? [] : off;
    for (const { uuid, guest } of switching)
      db.insert(heldRoutes).values({ uuid, vmid: guest.vmid, name: guest.name, state: "switching" }).run();
    const result = await executePlan(db, ctx, align, plan.id, { confirmation: plan.confirm, actor: ACTOR }, bus).catch(
      (e: unknown) => {
        forget(switching.map((o) => o.uuid));
        throw e;
      },
    );
    const ok = new Set(result.steps.filter((s) => s.status === "ok").map((s) => s.stepId));
    // A switch that failed is forgotten: if it went through after all, the route stays off until someone switches it on.
    for (const { uuid } of switching)
      if (ok.has(`route-off-${uuid}`))
        db.update(heldRoutes).set({ state: "off" }).where(eq(heldRoutes.uuid, uuid)).run();
      else forget([uuid]);
    // At once: left behind, a second stop would look like a route switched on by hand.
    const back = on.filter((uuid) => ok.has(`route-on-${uuid}`));
    forget(back);
    const succeeded = result.status === "succeeded";
    if (succeeded) retryAt = 0;
    log(`${plan.title}: ${result.status}`, succeeded);
  }

  return {
    async run(): Promise<void> {
      if (ctx.env.dryRun || busy) return;
      busy = true;
      try {
        await tick();
      } catch (e) {
        log(`routes could not follow their containers: ${e instanceof Error ? e.message : String(e)}`, false);
      } finally {
        busy = false;
      }
    },
  };
}
