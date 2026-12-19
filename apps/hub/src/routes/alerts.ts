import type { FastifyInstance } from "fastify";
import { AlertsStatus, ApiError } from "@overwatch/protocol";
import type { AppDeps } from "../app.ts";
import { audit } from "../actions/engine.ts";
import { actorOf } from "./guards.ts";

export async function alertRoutes(app: FastifyInstance, { deps }: { deps: AppDeps }) {
  const statusOf = (): AlertsStatus => {
    const a = deps.alerts ?? null;
    return {
      configured: a !== null,
      missing: deps.env.partial.alerts ?? [],
      service: a?.config.service ?? null,
      minSeverity: a?.config.minSeverity ?? "warn",
      lastRunAt: a?.status.lastRunAt ?? null,
      lastSentAt: a?.status.lastSentAt ?? null,
      lastError: a?.status.lastError ?? null,
      lastErrorAt: a?.status.lastErrorAt ?? null,
    };
  };

  app.get("/api/alerts", { schema: { response: { 200: AlertsStatus } } }, async () => statusOf());

  app.post(
    "/api/alerts/test",
    { schema: { response: { 200: AlertsStatus, 409: ApiError, 502: ApiError } } },
    async (req, reply) => {
      const a = deps.alerts ?? null;
      if (!a)
        return reply
          .status(409)
          .send({ statusCode: 409, error: "Conflict", message: "Phone alerts are not configured" });
      try {
        await a.sendTest();
      } catch (e) {
        const message = `Home Assistant refused the test notification: ${e instanceof Error ? e.message : String(e)}`;
        return reply.status(502).send({ statusCode: 502, error: "Bad Gateway", message });
      }
      audit(deps.db, {
        at: deps.now(),
        actor: actorOf(req),
        kind: "alerts",
        summary: `Sent a test notification to notify.${a.config.service}`,
        payload: {},
      });
      return statusOf();
    },
  );
}
