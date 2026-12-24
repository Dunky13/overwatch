import { eq } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createReadStream } from "node:fs";
import {
  ApiError,
  AgentQueueSample,
  DaemonReport,
  DaemonTarget,
  DaemonUpdate,
  ExecutorJob,
  ExecutorJobResult,
  JobIdParam,
  ReportResponse,
} from "@overwatch/protocol";
import { compareSemver, Semver, targetFor } from "../releases.ts";
import type { AppDeps } from "../app.ts";
import { executorJobs, hosts } from "../db/schema.ts";
import { orderCurrent, waitingIn } from "../actions/queue.ts";
import { nextJobFor } from "../jobs.ts";
import { HOST, hostOf } from "./guards.ts";
import { parseRoles, readSection, UPDATE_REQUEST_TTL_MS } from "../integrations/daemons/hosts.ts";
import { ingestReport } from "../integrations/daemons/ingest.ts";

const LOG_CAP = 64 * 1024;

export const daemonRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.post(
    "/api/daemon/v1/report",
    // Loose: unknown top-level keys are kept as generic sections by ingestReport.
    { ...HOST, schema: { body: DaemonReport.loose(), response: { 200: ReportResponse, 400: ApiError } } },
    async (req) => {
      const host = hostOf(req);
      const now = deps.now();
      ingestReport(deps.db, host.id, req.body, now, (m) => req.log.warn(m));
      deps.bus.emit("report", host.id, now);
      const info = req.body.host;
      const target = targetFor(info.os, info.arch);
      const latest = deps.releases.latestFor(target);
      const newer =
        latest !== null &&
        Semver.safeParse(info.daemonVersion).success &&
        compareSemver(latest, info.daemonVersion) > 0;
      const fresh = deps.db.select().from(hosts).where(eq(hosts.id, host.id)).get();
      const requested =
        fresh?.updateRequestedFrom === info.daemonVersion &&
        fresh.updateRequestedAt !== null &&
        now.getTime() - fresh.updateRequestedAt.getTime() < UPDATE_REQUEST_TTL_MS;
      // Skill-settings, queue-order and wake jobs ride on the report response: any host, no executor needed.
      let job =
        nextJobFor(deps.db, host.id, now, "skill-settings") ??
        nextJobFor(deps.db, host.id, now, "queue-order") ??
        nextJobFor(deps.db, host.id, now, "wake");
      // The queue may have changed since planning: check against the agentQueue section of this report when it
      // carries one, otherwise against the stored one. Entries newer than the order are fine; the host's
      // agent-heavy must still be able to move.
      const spec = job?.spec.kind === "queue-order" ? job.spec : null;
      const queue = spec
        ? (req.body.agentQueue ?? readSection(deps.db, host.id, "agentQueue", AgentQueueSample))
        : null;
      if (job && spec && !(waitingIn(queue, spec.lane).canMove && orderCurrent(queue, spec.lane, spec.order))) {
        deps.db
          .update(executorJobs)
          .set({
            status: "failed",
            finishedAt: now,
            logTail: `The ${spec.lane} queue changed since the plan was made, or agent-heavy can no longer move entries; reload the Queue page and reorder again.`,
          })
          .where(eq(executorJobs.id, job.id))
          .run();
        job = null;
      }
      if (job) deps.bus.emit("job", job.id, now);
      return {
        updateAvailable: newer || requested,
        ...(requested ? { updateNow: true } : {}),
        ...(job ? { job } : {}),
      };
    },
  );

  app.get(
    "/api/daemon/v1/update",
    {
      ...HOST,
      schema: {
        querystring: z.object({ target: DaemonTarget, current: Semver }),
        response: { 200: DaemonUpdate, 204: z.null() },
      },
    },
    async (req, reply) => {
      const update = deps.releases.updateFor(req.query.target, req.query.current);
      return update ?? reply.status(204).send(null);
    },
  );

  app.get(
    "/api/daemon/v1/update/:version/:target",
    { ...HOST, schema: { params: z.object({ version: Semver, target: DaemonTarget }) } },
    async (req, reply) => {
      const path = deps.releases.binaryPath(req.params.version, req.params.target);
      if (!path)
        return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "No such release file" });
      return reply.type("application/octet-stream").send(createReadStream(path));
    },
  );

  app.get(
    "/api/daemon/v1/jobs/next",
    { ...HOST, schema: { response: { 200: ExecutorJob, 204: z.null(), 403: ApiError } } },
    async (req, reply) => {
      const host = hostOf(req);
      const pi = parseRoles(host).includes("pi");
      if (!host.executor && !pi)
        return reply
          .status(403)
          .send({ statusCode: 403, error: "Forbidden", message: "Executor is not enabled for this host" });
      const kinds = [
        ...(host.executor ? (["community-script.install", "guest.update"] as const) : []),
        ...(pi ? (["host.update"] as const) : []),
      ];
      const job = kinds.reduce<ExecutorJob | null>(
        (found, kind) => found ?? nextJobFor(deps.db, host.id, deps.now(), kind),
        null,
      );
      if (!job) return reply.status(204).send(null);
      deps.bus.emit("job", job.id, deps.now());
      return job;
    },
  );

  app.post(
    "/api/daemon/v1/jobs/:id/result",
    {
      ...HOST,
      schema: {
        params: JobIdParam,
        body: ExecutorJobResult,
        response: { 200: z.object({ ok: z.literal(true) }), 404: ApiError, 409: ApiError },
      },
    },
    async (req, reply) => {
      const host = hostOf(req);
      const job = deps.db.select().from(executorJobs).where(eq(executorJobs.id, req.params.id)).get();
      // Another host's job looks identical to a missing one.
      if (!job || job.hostId !== host.id)
        return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "No such job" });
      if (req.body.jobId !== job.id)
        return reply
          .status(409)
          .send({ statusCode: 409, error: "Conflict", message: "jobId in body does not match the URL" });
      // The daemon never stops an update it started, so how a cancelled one ended is still news: the next plan warns
      // about a failure, and the log names the snapshot.
      const lateResult =
        job.status === "cancelled" &&
        job.kind === "guest.update" &&
        job.assignedAt !== null &&
        req.body.status !== "running";
      if (
        job.status === "succeeded" ||
        job.status === "failed" ||
        (job.status === "cancelled" && !lateResult) ||
        job.status === "queued"
      ) {
        return reply.status(409).send({ statusCode: 409, error: "Conflict", message: `Job is ${job.status}` });
      }
      const r = req.body;
      deps.db
        .update(executorJobs)
        .set({
          status: r.status,
          exitCode: r.exitCode,
          logTail: r.logTail.slice(-LOG_CAP),
          finishedAt: r.status === "running" ? null : deps.now(),
        })
        .where(eq(executorJobs.id, job.id))
        .run();
      deps.bus.emit("job", job.id, deps.now());
      return { ok: true as const };
    },
  );
};
