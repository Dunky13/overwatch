import { defineIntegration } from "../define.ts";
import { listHosts } from "./hosts.ts";

// Ingest happens in the /api/daemon/v1/report route; polling only summarises host liveness.
export const daemons = defineIntegration({
  id: "daemons",
  name: "Machine daemons",
  pollIntervalSec: 30,
  configure: () => ({ ok: true, client: null }),
  async poll(_client, ctx) {
    // A corrupt mirrored release must be visible, not silently ignored.
    const bad = ctx.releases?.problems() ?? [];
    if (bad.length > 0) {
      throw new Error(`corrupt daemon release manifest: ${bad.map((p) => `${p.version} (${p.message})`).join("; ")}`);
    }
    const now = ctx.now();
    return {
      hosts: listHosts(ctx.db, now).map(({ summary }) => ({
        id: summary.id,
        name: summary.name,
        online: summary.online,
        lastSeenAt: summary.lastSeenAt,
      })),
    };
  },
});
