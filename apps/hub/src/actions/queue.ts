import { eq } from "drizzle-orm";
import { AgentQueueSample } from "@overwatch/protocol";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { hosts } from "../db/schema.ts";
import { readSection } from "../integrations/daemons/hosts.ts";
import { defineAction, PlanError } from "./types.ts";

const Input = z.object({
  host: z.string().min(1),
  lane: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  // Desired order of every waiting entry in the lane. Coerced so the plain-text form can submit "12,13,14".
  order: z
    .array(z.coerce.number().int().positive())
    .min(2)
    .max(100)
    .refine((o) => new Set(o).size === o.length, "order lists an entry twice"),
});

type Section = z.infer<typeof AgentQueueSample> | null;

/** The waiting, reorderable entries of `lane` in queue order, and whether the host's agent-heavy can move them. */
export function waitingIn(sec: Section, lane: string) {
  const jobs = sec?.ok ? sec.jobs : [];
  const waiting = jobs
    .filter((j) => j.lane === lane && j.canReorder === true)
    .toSorted((a, b) => (a.queuePosition ?? Infinity) - (b.queuePosition ?? Infinity) || a.id - b.id);
  return { waiting, canMove: sec?.ok === true && sec.canMove === true };
}

/**
 * True when every id in `order` is still waiting in `lane` and any other waiting entry is a newcomer. agent-heavy
 * ids only increase, so a newcomer is an id above everything in `order`; an older entry missing from `order`
 * means the queue changed since the plan and the plan is stale.
 */
export function orderCurrent(sec: Section, lane: string, order: number[]): boolean {
  const ids = new Set(waitingIn(sec, lane).waiting.map((j) => j.id));
  const newest = Math.max(...order);
  return order.every((id) => ids.has(id)) && [...ids].every((id) => order.includes(id) || id > newest);
}

const sectionOf = (db: Db, hostId: string): Section => readSection(db, hostId, "agentQueue", AgentQueueSample);

const NEWCOMER_WARNING =
  "Entries that arrive after this reorder join by agent-heavy's priority-then-ID rule, so they can land among the reordered entries rather than at the end.";

// Moves waiting entries with `agent-heavy next` and `move`; running jobs and held leases are never touched.
export const queueReorder = defineAction({
  id: "queue.reorder",
  name: "Reorder queue",
  description: "Set the order of the waiting entries in one agent-heavy lane on one host.",
  integration: "daemons",
  input: Input,
  unavailable: (ctx) =>
    ctx.db
      .select({ id: hosts.id })
      .from(hosts)
      .all()
      .some(({ id }) => {
        const sec = sectionOf(ctx.db, id);
        return sec?.ok === true && sec.canMove === true && sec.jobs.some((j) => j.canReorder === true);
      })
      ? null
      : "No host can reorder its queue yet: it needs a newer overwatchd and an agent-heavy with `move`.",
  async plan(input, ctx) {
    const host = ctx.db.select().from(hosts).where(eq(hosts.id, input.host)).get();
    if (!host) throw new PlanError("host not found", 404);
    const { waiting: all, canMove } = waitingIn(sectionOf(ctx.db, host.id), input.lane);
    if (!canMove)
      throw new PlanError(`The agent-heavy on ${host.name} is too old to reorder (it has no \`move\` command)`, 409);
    if (!orderCurrent(sectionOf(ctx.db, host.id), input.lane, input.order))
      throw new PlanError(
        `The ${input.lane} queue on ${host.name} changed since you opened it; reload the Queue page and reorder again`,
        409,
      );
    // Newcomers are left where agent-heavy put them, so only the entries being ordered are compared.
    const waiting = all.filter((j) => input.order.includes(j.id));
    // Warnings are not part of the stored-vs-fresh comparison in assertUnchanged (steps and confirm only).
    const warnings = [
      ...(waiting.every((j, i) => j.id === input.order[i])
        ? ["This is already the current order; nothing would move."]
        : []),
      NEWCOMER_WARNING,
    ];
    const titles = new Map(waiting.map((j) => [j.id, j.title ?? `Job ${j.id}`]));
    const listed = input.order.map((id) => `#${id} ${titles.get(id)}`).join(", ");
    const title = `Reorder the ${input.lane} queue on ${host.name} (${waiting.length} entries)`;
    return {
      title,
      confirm: input.lane,
      reclaim: null,
      warnings,
      steps: [
        {
          id: "queue-order",
          description: `${title}: agent-heavy next and move, new order: ${listed}`,
          request: {
            kind: "executor",
            hostId: host.id,
            spec: { kind: "queue-order", lane: input.lane, order: input.order },
          },
        },
      ],
    };
  },
});
