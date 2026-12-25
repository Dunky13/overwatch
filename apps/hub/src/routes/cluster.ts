import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, eq } from "drizzle-orm";
import { ApiError, IdParam, PiUpdateList, PodLogs, PodLogsQuery } from "@overwatch/protocol";
import { audit } from "../actions/engine.ts";
import type { AppDeps } from "../app.ts";
import { executorJobs } from "../db/schema.ts";
import { HttpError } from "../http.ts";
import { listHosts } from "../integrations/daemons/hosts.ts";
import { toJson } from "../json.ts";
import { packageDrift } from "../packageDrift.ts";
import { piUpdates } from "../piUpdates.ts";
import { actorOf } from "./guards.ts";

const MAX_CHARS = 256 * 1024;

export const clusterRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const updates = () => {
    const pis = piUpdates(deps.db, listHosts(deps.db, deps.now()));
    return { pis, drift: packageDrift(deps.db, pis) };
  };

  app.get("/api/cluster/updates", { schema: { response: { 200: PiUpdateList } } }, async () => updates());

  // Takes back an update that has not started. One that has started always finishes.
  app.post(
    "/api/cluster/updates/:id/cancel",
    { schema: { params: IdParam, response: { 200: PiUpdateList, 409: ApiError } } },
    async (req, reply) => {
      const now = deps.now();
      const { changes } = deps.db
        .update(executorJobs)
        .set({ status: "cancelled", finishedAt: now })
        .where(
          and(
            eq(executorJobs.hostId, req.params.id),
            eq(executorJobs.kind, "host.update"),
            eq(executorJobs.status, "queued"),
          ),
        )
        .run();
      if (changes === 0)
        return reply
          .status(409)
          .send({ statusCode: 409, error: "Conflict", message: "No update is waiting: it may have just started" });
      const view = updates();
      audit(deps.db, {
        at: now,
        actor: actorOf(req),
        kind: "update",
        summary: `Took back the waiting update of ${view.pis.find((p) => p.hostId === req.params.id)?.name ?? "a machine"}`,
        payload: toJson({ hostId: req.params.id }),
      });
      deps.bus.emit("job", req.params.id, now);
      return view;
    },
  );

  app.get(
    "/api/cluster/logs",
    {
      schema: {
        querystring: PodLogsQuery,
        response: { 200: PodLogs, 403: ApiError, 404: ApiError, 409: ApiError, 502: ApiError },
      },
    },
    async (req, reply) => {
      const k8s = deps.runtimes.find((r) => r.id === "k3s")?.http ?? null;
      if (!k8s) return reply.status(409).send({ statusCode: 409, error: "Conflict", message: "k3s is not configured" });
      const q = req.query;
      try {
        const text = await k8s.getText(
          `/api/v1/namespaces/${q.namespace}/pods/${q.pod}/log`,
          {
            tailLines: String(q.tail),
            // Lines are not bytes: also cap what the API server sends.
            limitBytes: String(MAX_CHARS),
            timestamps: "true",
            previous: q.previous,
            ...(q.container ? { container: q.container } : {}),
          },
          MAX_CHARS,
        );
        // limitBytes cut the log when the body reached it.
        return { text, truncated: Buffer.byteLength(text, "utf8") >= MAX_CHARS };
      } catch (e) {
        if (e instanceof HttpError && (e.status === 403 || e.status === 404 || e.status === 400)) {
          const status = e.status === 400 ? 404 : e.status;
          const message =
            e.status === 403
              ? "The hub's k3s account may not read logs: grant pods/log get to the overwatch-hub ClusterRole."
              : e.status === 404
                ? "No such pod or container."
                : "No logs for that container (a previous instance may not exist).";
          return reply
            .status(status)
            .send({ statusCode: status, error: e.status === 403 ? "Forbidden" : "Not Found", message });
        }
        const message = e instanceof Error ? e.message.slice(0, 300) : String(e);
        return reply.status(502).send({ statusCode: 502, error: "Bad Gateway", message: `k3s: ${message}` });
      }
    },
  );
};
