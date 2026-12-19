import { IntegrationSnapshot } from "@overwatch/protocol";
import { z } from "zod";
import { writeSamples } from "../metrics.ts";
import { readRow, readSnapshot, saveError, saveNotConfigured, saveOk } from "./store.ts";
import type { Integration, IntegrationDef, IntegrationId, IntegrationRuntime } from "./types.ts";

// undici reports every network failure as "fetch failed"; the cause's code says which (refused, DNS, TLS...).
const Cause = z.object({ cause: z.object({ code: z.string() }) });

export function errorMessage(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const c = Cause.safeParse(e);
  return c.success && !e.message.includes(c.data.cause.code) ? `${e.message} (${c.data.cause.code})` : e.message;
}

export function defineIntegration<Id extends IntegrationId, C>(def: IntegrationDef<Id, C>): Integration {
  return {
    id: def.id,
    create(deps): IntegrationRuntime {
      const base = { id: def.id, name: def.name, pollIntervalSec: def.pollIntervalSec };
      let configured: ReturnType<typeof def.configure>;
      try {
        configured = def.configure(deps);
      } catch (e) {
        configured = { ok: false, reason: `configuration error: ${errorMessage(e)}` };
      }
      if (!configured.ok) {
        saveNotConfigured(deps.db, def.id, configured.reason);
        return { ...base, configured: false, reason: configured.reason, http: null, poll: async () => {} };
      }
      const client = configured.client;
      let running = false;
      return {
        ...base,
        configured: true,
        reason: null,
        http: def.http?.(client) ?? null,
        async poll() {
          if (running) return;
          running = true;
          const at = deps.now();
          try {
            const previous = readSnapshot(deps.db, def.id);
            const ctx = { ...deps, previous, previousAt: readRow(deps.db, def.id)?.lastPollAt ?? null };
            const data = await def.poll(client, ctx);
            // Validate the module's output against the shared contract before storing it.
            const snap = IntegrationSnapshot.parse({ id: def.id, data });
            saveOk(deps.db, snap, at);
            if (def.metrics) {
              writeSamples(deps.db, def.metrics(data, ctx), at.getTime());
            }
          } catch (e) {
            saveError(deps.db, def.id, errorMessage(e), at);
          } finally {
            running = false;
            deps.bus.emit("integration", def.id, at);
          }
        },
      };
    },
  };
}
