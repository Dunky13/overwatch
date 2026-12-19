import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  ApiError,
  PrintJobParam,
  PrintSettings,
  PrintOptionList,
  PrintStatus,
  PrintSubmitQuery,
  PrintSubmitResult,
} from "@overwatch/protocol";
import { audit } from "../actions/engine.ts";
import type { AppDeps } from "../app.ts";
import { createPrintClient } from "../print.ts";
import { submitPrint } from "../printJob.ts";
import { actorOf } from "./guards.ts";

const TYPES = ["application/pdf", "image/jpeg", "image/png", "text/plain"] as const;
const MAGIC: Record<string, number[]> = {
  "application/pdf": [0x25, 0x50, 0x44, 0x46, 0x2d],
  "image/jpeg": [0xff, 0xd8, 0xff],
  "image/png": [0x89, 0x50, 0x4e, 0x47],
};
const matchesType = (type: string, body: Buffer): boolean => {
  const magic = MAGIC[type];
  return magic ? magic.every((b, i) => body[i] === b) : !body.includes(0);
};

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s)
      .replace(/\p{Cc}/gu, "")
      .trim();
  } catch {
    return "";
  }
};
const SubmitHeaders = z.object({ "x-print-title": z.string().transform(decode).pipe(z.string().min(1).max(200)) });

const PpdParams = z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/));

const err = (statusCode: number, error: string, message: string) => ({ statusCode, error, message });

export const printRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const client = deps.print ?? createPrintClient();
  const queue = deps.env.print?.queue;
  const notConfigured = err(503, "Service Unavailable", "Printing is not configured (set PRINT_QUEUE)");

  // Scoped to this plugin. The default text/plain (string) parser is replaced so the body stays raw bytes.
  app.removeContentTypeParser("text/plain");
  app.addContentTypeParser([...TYPES], { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.get("/api/print", { schema: { response: { 200: PrintStatus, 502: ApiError } } }, async () => {
    if (!queue) return { configured: false as const, reason: "PRINT_QUEUE is not set." };
    return { configured: true as const, queue, ...(await client.status(queue)) };
  });

  app.get(
    "/api/print/options",
    { schema: { response: { 200: PrintOptionList, 502: ApiError, 503: ApiError } } },
    async (_req, reply) => (queue ? { options: await client.options(queue) } : reply.status(503).send(notConfigured)),
  );

  app.post(
    "/api/print",
    {
      schema: {
        querystring: PrintSubmitQuery,
        // The custom header forces a CORS preflight, so a cross-site form cannot submit jobs.
        headers: SubmitHeaders,
        response: { 201: PrintSubmitResult, 400: ApiError, 415: ApiError, 502: ApiError, 503: ApiError },
      },
    },
    async (req, reply) => {
      if (!queue) return reply.status(503).send(notConfigured);
      const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      const body = req.body;
      if (!TYPES.some((t) => t === type) || !Buffer.isBuffer(body))
        return reply.status(415).send(err(415, "Unsupported Media Type", `Allowed types: ${TYPES.join(", ")}`));
      if (body.length === 0) return reply.status(400).send(err(400, "Bad Request", "Empty file"));
      if (!matchesType(type, body))
        return reply.status(415).send(err(415, "Unsupported Media Type", `File content is not ${type}`));
      const title = req.headers["x-print-title"];
      // Parsed again to drop the loose query's extra keys: only known settings reach lp and the audit log.
      const settings = PrintSettings.parse(req.query);
      // `ppd.<Key>=<Choice>` must name an option and choice the queue's PPD really offers.
      const requested = PpdParams.safeParse(
        Object.fromEntries(
          Object.entries(req.query)
            .filter(([k]) => k.startsWith("ppd."))
            .map(([k, v]) => [k.slice(4), v]),
        ),
      );
      if (!requested.success) return reply.status(400).send(err(400, "Bad Request", "Invalid ppd.* parameter"));
      const ppd = requested.data;
      if (Object.keys(ppd).length > 0) {
        const known = await client.options(queue);
        for (const [k, v] of Object.entries(ppd)) {
          const opt = known.find((o) => o.key === k);
          if (!opt) return reply.status(400).send(err(400, "Bad Request", `Unknown printer option ${k}`));
          if (!opt.choices.includes(v))
            return reply.status(400).send(err(400, "Bad Request", `Option ${k} has no choice ${v}`));
        }
      }
      const dir = await mkdtemp(join(tmpdir(), "overwatch-print-"));
      let jobId = 0;
      try {
        const file = join(dir, randomUUID());
        await writeFile(file, body, { mode: 0o600 });
        jobId = await submitPrint({
          ...deps,
          client,
          queue,
          actor: actorOf(req),
          file,
          title,
          settings: { ...settings, ppd },
          payload: { bytes: body.length },
        });
      } finally {
        // Removed before replying, so the response never races the cleanup.
        await rm(dir, { recursive: true, force: true });
      }
      return reply.status(201).send({ jobId });
    },
  );

  app.delete(
    "/api/print/jobs/:id",
    {
      schema: {
        params: PrintJobParam,
        response: { 204: z.null(), 404: ApiError, 409: ApiError, 502: ApiError, 503: ApiError },
      },
    },
    async (req, reply) => {
      if (!queue) return reply.status(503).send(notConfigured);
      const { id } = req.params;
      await client.cancel(queue, id);
      audit(deps.db, {
        at: deps.now(),
        actor: actorOf(req),
        kind: "print",
        summary: `Cancelled print job ${queue}-${id}`,
        payload: { queue, jobId: id },
      });
      return reply.status(204).send(null);
    },
  );
};
