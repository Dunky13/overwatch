import { eq } from "drizzle-orm";
import { z } from "zod";
import { wakeDevices } from "../db/schema.ts";
import { relayFor } from "../homelab.ts";
import { listHosts } from "../integrations/daemons/hosts.ts";
import { defineAction, PlanError } from "./types.ts";

export const wakeDevice = defineAction({
  id: "device.wake",
  name: "Wake a device",
  description: "Send a Wake-on-LAN packet to a saved device, from a machine on its own network.",
  integration: "daemons",
  input: z.object({ deviceId: z.uuid() }),
  unavailable: (ctx) => (ctx.db.select().from(wakeDevices).get() ? null : "Save a device on the Homelab page first"),
  async plan(input, ctx) {
    const d = ctx.db.select().from(wakeDevices).where(eq(wakeDevices.id, input.deviceId)).get();
    if (!d) throw new PlanError("No such device", 404);
    const relay = relayFor(d.ip, listHosts(ctx.db, ctx.now()));
    if (!relay)
      throw new PlanError(
        `No online host is on the network of ${d.name} (${d.ip}), and a wake packet cannot leave it`,
        409,
      );
    return {
      title: `Wake ${d.name}`,
      confirm: d.name,
      reclaim: null,
      warnings: [],
      steps: [
        {
          id: "wake",
          description: `${relay.name} sends a wake packet for ${d.mac} to ${relay.broadcast}`,
          request: {
            kind: "executor",
            hostId: relay.hostId,
            spec: { kind: "wake", mac: d.mac, broadcast: relay.broadcast },
          },
        },
      ],
    };
  },
});
