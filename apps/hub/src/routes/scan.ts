import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  PrintSettings,
  ApiError,
  PrintSubmitResult,
  ScanFileQuery,
  ScanIdParam,
  ScanInfo,
  ScanPrintBody,
  ScanResult,
  ScanSettings,
} from "@overwatch/protocol";
import { audit } from "../actions/engine.ts";
import type { AppDeps } from "../app.ts";
import { createPrintClient, PrintError } from "../print.ts";
import { submitPrint } from "../printJob.ts";
import { createScanClient, ScanError, summarize } from "../scan.ts";
import { createScanStore } from "../scans.ts";
import { actorOf } from "./guards.ts";

const ERRORS = { 400: ApiError, 404: ApiError, 409: ApiError, 502: ApiError, 503: ApiError };

export const scanRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const url = deps.env.scan?.url;
  const client = url ? (deps.scan ?? createScanClient(url, { fetch: deps.fetch })) : null;
  const printer = deps.print ?? createPrintClient();
  // Next to the database: the systemd StateDirectory in production. In-memory databases (tests) use the temp dir.
  const dir =
    deps.scanDir ??
    join(deps.env.databasePath === ":memory:" ? tmpdir() : dirname(resolve(deps.env.databasePath)), "scans");
  const store = createScanStore(deps.db, dir, deps.now, (m) => instance.log.warn(m));
  let scanning = false;
  const prune = () => store.prune().catch((e: unknown) => instance.log.warn({ err: e }, "scan store cleanup failed"));
  await prune();
  // Retention also holds while the hub sits idle; the timer must not keep the process alive or outlive the app.
  const timer = setInterval(() => void prune(), 3600_000);
  timer.unref();
  instance.addHook("onClose", async () => clearInterval(timer));

  const notConfigured = () => new ScanError("Scanning is not configured (set SCANNER_URL)", 503);
  const stored = async (id: string) => {
    await prune();
    const row = store.get(id);
    if (!row) throw new ScanError("No such scan", 404);
    return row;
  };

  app.get("/api/scan", { schema: { response: { 200: ScanInfo } } }, async () => {
    if (!client) return { configured: false as const, reason: "SCANNER_URL is not set." };
    const status = await client.status().catch(() => null);
    const capabilities = status ? await client.capabilities().catch(() => null) : null;
    return {
      configured: true as const,
      reachable: status !== null,
      state: status?.state ?? null,
      adfState: status?.adfState ?? null,
      scanning,
      capabilities: capabilities ?? client.cachedCapabilities(),
    };
  });

  app.post(
    "/api/scan",
    { schema: { body: ScanSettings, response: { 201: ScanResult, ...ERRORS } } },
    async (req, reply) => {
      if (!client) throw notConfigured();
      if (scanning) throw new ScanError("A scan is already in progress", 409);
      scanning = true;
      try {
        const summary = summarize(req.body);
        const files = await store.add(await client.scan(req.body), summary);
        audit(deps.db, {
          at: deps.now(),
          actor: actorOf(req),
          kind: "scan",
          summary: `Scanned ${files.length} file(s): ${summary}`,
          payload: { ...req.body, files: files.map((f) => ({ id: f.id, bytes: f.bytes, pages: f.pages })) },
        });
        return reply.status(201).send({ scans: files });
      } finally {
        scanning = false;
      }
    },
  );

  app.get(
    "/api/scans",
    { schema: { response: { 200: ScanResult } } },
    async () => (await prune(), { scans: store.list() }),
  );

  app.get(
    "/api/scans/:id/file",
    { schema: { params: ScanIdParam, querystring: ScanFileQuery } },
    async (req, reply) => {
      const row = await stored(req.params.id);
      const body = await store.read(row).catch(() => {
        throw new ScanError("The scan file is gone", 404);
      });
      return reply
        .header("content-type", row.mime)
        .header(
          "content-disposition",
          `${req.query.download === "1" ? "attachment" : "inline"}; filename="${row.name}"`,
        )
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "private, no-store")
        .send(body);
    },
  );

  app.delete(
    "/api/scans/:id",
    { schema: { params: ScanIdParam, response: { 204: z.null(), ...ERRORS } } },
    async (req, reply) => {
      const row = await stored(req.params.id);
      await store.remove(row.id);
      audit(deps.db, {
        at: deps.now(),
        actor: actorOf(req),
        kind: "scan",
        summary: `Deleted scan ${row.name}`,
        payload: { id: row.id, name: row.name },
      });
      return reply.status(204).send(null);
    },
  );

  // Scan + print = copy. Orientation, colour and the rest stay at their "auto" defaults; the page chooses only the
  // number of copies and whether to print two-sided.
  app.post(
    "/api/scans/:id/print",
    { schema: { params: ScanIdParam, body: ScanPrintBody, response: { 201: PrintSubmitResult, ...ERRORS } } },
    async (req, reply) => {
      const queue = deps.env.print?.queue;
      if (!queue) throw new PrintError("Printing is not configured (set PRINT_QUEUE)", 503);
      const row = await stored(req.params.id);
      const jobId = await submitPrint({
        ...deps,
        client: printer,
        queue,
        actor: actorOf(req),
        file: store.pathOf(row),
        title: row.name,
        // Copies and sides come from the body; every other setting takes its default.
        settings: { ...PrintSettings.parse(req.body), ppd: {} },
        payload: { scanId: row.id },
      });
      return reply.status(201).send({ jobId });
    },
  );
};
