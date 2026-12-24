import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { eq } from "drizzle-orm";
import { AcknowledgeRequest, ApiError, HomelabView, WakeDeviceIdParam, WakeDeviceInput } from "@overwatch/protocol";
import type { AppDeps } from "../app.ts";
import { audit } from "../actions/engine.ts";
import { unpackSnapshots } from "../attention.ts";
import { acknowledgedFindings, wakeDevices } from "../db/schema.ts";
import { buildHomelab } from "../homelab.ts";
import { listHosts } from "../integrations/daemons/hosts.ts";
import { toJson } from "../json.ts";
import { allSnapshots } from "../overview.ts";
import { actorOf } from "./guards.ts";

export const homelabRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const { db } = deps;
  const view = () =>
    buildHomelab(db, unpackSnapshots(allSnapshots(db, deps.runtimes)), listHosts(db, deps.now()), deps.env.site.lanes);

  app.get("/api/homelab", { schema: { response: { 200: HomelabView } } }, async () => view());

  // Audited: accepting a security finding silences it in Attention.
  app.post(
    "/api/homelab/findings",
    { schema: { body: AcknowledgeRequest, response: { 200: HomelabView, 404: ApiError } } },
    async (req, reply) => {
      const { key, acknowledged } = req.body;
      const now = deps.now();
      const finding = view().findings.find((f) => f.key === key);
      if (!finding)
        return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "No such finding any more" });
      if (acknowledged)
        db.insert(acknowledgedFindings).values({ key, acknowledgedAt: now }).onConflictDoNothing().run();
      else db.delete(acknowledgedFindings).where(eq(acknowledgedFindings.key, key)).run();
      audit(db, {
        at: now,
        actor: actorOf(req),
        kind: "dismiss",
        summary: `${acknowledged ? "Accepted" : "Reopened"} finding: ${finding.title}`,
        payload: toJson({ key, acknowledged }),
      });
      deps.bus.emit("homelab", key, now);
      return view();
    },
  );

  // The list of devices is a preference; waking one goes through the device.wake action.
  app.post(
    "/api/homelab/devices",
    { schema: { body: WakeDeviceInput, response: { 200: HomelabView, 409: ApiError } } },
    async (req, reply) => {
      const id = randomUUID();
      const added = db
        .insert(wakeDevices)
        .values({ id, ...req.body, createdAt: deps.now() })
        .onConflictDoNothing()
        .run();
      if (added.changes === 0)
        return reply
          .status(409)
          .send({ statusCode: 409, error: "Conflict", message: `${req.body.mac} is already in the list` });
      deps.bus.emit("homelab", id, deps.now());
      return view();
    },
  );
  app.delete(
    "/api/homelab/devices/:id",
    { schema: { params: WakeDeviceIdParam, response: { 200: HomelabView } } },
    async (req) => {
      db.delete(wakeDevices).where(eq(wakeDevices.id, req.params.id)).run();
      deps.bus.emit("homelab", req.params.id, deps.now());
      return view();
    },
  );
};
