import { createHttpClient } from "./http.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { lookup } from "node:dns/promises";
import { createGunzip } from "node:zlib";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { hasZodFastifySchemaValidationErrors, serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import type { Action, ActionContext, HttpTarget } from "./actions/types.ts";
import type { Catalog } from "./actions/catalog.ts";
import { PRINT_MAX_BYTES } from "@overwatch/protocol";
import { PairingError } from "./pairing.ts";
import { PlanError } from "./actions/types.ts";
import type { Authenticator } from "./auth.ts";
import type { Db } from "./db/client.ts";
import type { Env } from "./env.ts";
import type { EventBus } from "./events.ts";
import type { FetchLike } from "./http.ts";
import type { ReleaseStore } from "./releases.ts";
import type { IntegrationRuntime } from "./integrations/types.ts";
import { authenticateToken, HostRulesError } from "./integrations/daemons/hosts.ts";
import { PUBLIC, type RouteAuth } from "./routes/guards.ts";
import { actionRoutes } from "./routes/actions.ts";
import { daemonRoutes } from "./routes/daemon.ts";
import { onboardingRoutes } from "./routes/onboarding.ts";
import { printRoutes } from "./routes/print.ts";
import { readRoutes } from "./routes/read.ts";
import { storageRoutes } from "./routes/storage.ts";
import { clusterRoutes } from "./routes/cluster.ts";
import { PrintError, type PrintClient } from "./print.ts";
import { ScanError, type ScanClient } from "./scan.ts";
import { scanRoutes } from "./routes/scan.ts";
import { printer3dRoutes } from "./routes/printer3d.ts";
import { alertRoutes } from "./routes/alerts.ts";
import { homelabRoutes } from "./routes/homelab.ts";
import type { Alerts } from "./alerts.ts";

export type AppDeps = {
  env: Env;
  db: Db;
  fetch: FetchLike;
  auth: Authenticator;
  bus: EventBus;
  now: () => Date;
  runtimes: IntegrationRuntime[];
  releases: ReleaseStore;
  // Base64 ed25519 release public key embedded in /install.sh; null = installer not served.
  releasePubkey: string | null;
  actions: Action[];
  catalog: Catalog | null;
  k8sTemplatesDir: string;
  sleep: (ms: number) => Promise<void>;
  lookup?: (host: string) => Promise<string[]>;
  // How long POST /execute waits for a long-running execution before returning its progress.
  executeWaitMs?: number;
  // CUPS client; tests inject one backed by a fake runner. Default: real lp/lpstat.
  print?: PrintClient;
  // eSCL scanner client and scan storage directory; tests inject a client over a fake fetch and a temp dir.
  scan?: ScanClient;
  scanDir?: string;
  // Phone alerts; null when HA_URL, HA_TOKEN and ALERT_NOTIFY_SERVICE are not all set.
  alerts?: Alerts | null;
  logger?: boolean;
};

const defaultLookup = async (host: string): Promise<string[]> =>
  (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);

const STATUS_NAMES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
};
const UNAUTHORIZED_HOST = { statusCode: 401, error: "Unauthorized", message: "Missing or invalid host token" };

declare module "fastify" {
  interface FastifyInstance {
    routeTable: { method: string; url: string; auth: RouteAuth; explicit: boolean }[];
  }
}

export function actionContext(deps: AppDeps): ActionContext {
  const targetToRuntime: Record<Exclude<HttpTarget, "gitops">, string> = {
    proxmox: "proxmox",
    opnsense: "opnsense",
    tailscale: "tailscale",
    k8s: "k3s",
  };
  // The cluster's GitOps repo on Forgejo, with its own write token (no integration runtime behind it).
  const g = deps.env.gitops;
  const gitops = g
    ? createHttpClient({
        baseUrl: `${g.url}/api/v1`,
        headers: () => ({ authorization: `token ${g.token}` }),
        fetch: deps.fetch,
      })
    : null;
  return {
    env: deps.env,
    db: deps.db,
    fetch: deps.fetch,
    now: deps.now,
    sleep: deps.sleep,
    lookup: deps.lookup ?? defaultLookup,
    catalog: deps.catalog,
    k8sTemplatesDir: deps.k8sTemplatesDir,
    http: (target) =>
      target === "gitops" ? gitops : (deps.runtimes.find((r) => r.id === targetToRuntime[target])?.http ?? null),
  };
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: deps.logger ?? false, trustProxy: deps.env.trustProxy, bodyLimit: PRINT_MAX_BYTES });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest("user", null);
  app.decorateRequest("daemonHost", null);

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: "Request validation failed",
        issues: err.validation.map((v) => ({ path: v.instancePath || v.schemaPath, message: v.message ?? "invalid" })),
      });
    }
    const status =
      err instanceof PairingError || err instanceof PlanError || err instanceof PrintError || err instanceof ScanError
        ? err.status
        : err instanceof HostRulesError
          ? 422
          : typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500
            ? err.statusCode
            : 500;
    if (status === 500) req.log.error({ err }, "unhandled error");
    const message = status === 500 ? "Internal Server Error" : err.message;
    return reply.status(status).send({ statusCode: status, error: STATUS_NAMES[status] ?? err.name, message });
  });

  // Daemon bodies may be gzip-encoded.
  app.addHook("preParsing", async (req, _reply, payload) => {
    if (req.routeOptions.config.auth !== "host" || req.headers["content-encoding"] !== "gzip") return payload;
    const gunzip = createGunzip();
    let compressed = 0;
    payload.on("data", (chunk: Buffer) => (compressed += chunk.length));
    payload.on("error", (e) => gunzip.destroy(e));
    // Fastify compares Content-Length with the compressed byte count.
    Object.defineProperty(gunzip, "receivedEncodedLength", { get: () => compressed });
    return payload.pipe(gunzip);
  });

  // Default-deny: a route without an explicit `config.auth` requires the owner session. The decision uses the
  // matched route, so absolute-form request targets and path tricks cannot skip it.
  app.addHook("onRequest", async (req, reply) => {
    const mode = req.routeOptions.config.auth ?? "owner";
    if (mode === "public") return;
    if (mode === "host") {
      const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
      req.daemonHost = m?.[1] ? authenticateToken(deps.db, m[1], deps.now()) : null;
      if (!req.daemonHost) return reply.status(401).send(UNAUTHORIZED_HOST);
      return;
    }
    req.user = await deps.auth.authenticate(req);
    if (!req.user)
      return reply.status(401).send({ statusCode: 401, error: "Unauthorized", message: "Sign in required" });
  });

  // Every route and the auth it resolved to (asserted by the route-table test).
  const routeTable: { method: string; url: string; auth: RouteAuth; explicit: boolean }[] = [];
  app.addHook("onRoute", (r) => {
    const methods = Array.isArray(r.method) ? r.method : [r.method];
    for (const method of methods)
      routeTable.push({ method, url: r.url, auth: r.config?.auth ?? "owner", explicit: r.config?.auth !== undefined });
  });
  app.decorate("routeTable", routeTable);

  deps.auth.mount(app);
  await app.register(daemonRoutes, { deps });
  await app.register(readRoutes, { deps });
  await app.register(actionRoutes, { deps });
  await app.register(onboardingRoutes, { deps });
  await app.register(storageRoutes, { deps });
  await app.register(clusterRoutes, { deps });
  await app.register(printRoutes, { deps });
  await app.register(scanRoutes, { deps });
  await app.register(printer3dRoutes, { deps });
  await app.register(alertRoutes, { deps });
  await app.register(homelabRoutes, { deps });

  const dist = deps.env.webDist;
  if (dist && existsSync(join(dist, "index.html"))) {
    // The SPA: static files (and index.html for client-side routes), public like the rest of the shell.
    await app.register(fastifyStatic, { root: dist, serve: false });
    app.get("/*", PUBLIC, (req, reply) => {
      const path = decodeURIComponent((req.url.split("?")[0] ?? "/").replace(/^https?:\/\/[^/]+/, ""));
      if (path.startsWith("/api/")) return reply.status(404).send(notFoundBody(req.method, req.url));
      const rel = path.replace(/^\/+/, "");
      const isFile = rel !== "" && !rel.split("/").includes("..") && existsSync(join(dist, rel));
      return reply.sendFile(isFile ? rel : "index.html");
    });
  }
  app.setNotFoundHandler((req, reply) => reply.status(404).send(notFoundBody(req.method, req.url)));
  return app;
}

const notFoundBody = (method: string, url: string) => ({
  statusCode: 404,
  error: "Not Found",
  message: `Route ${method} ${url} not found`,
});
