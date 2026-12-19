import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { ApiError, PodLogs, PodLogsQuery } from "@overwatch/protocol";
import type { AppDeps } from "../app.ts";
import { HttpError } from "../http.ts";

const MAX_CHARS = 256 * 1024;

export const clusterRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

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
