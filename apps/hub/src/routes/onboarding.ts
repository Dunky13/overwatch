import { createReadStream } from "node:fs";
import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  ApiError,
  ApprovePairingRequest,
  DaemonTarget,
  DiscoveryKeyParam,
  PairRequest,
  PairResponse,
  PairStatus,
  PairingIdParam,
  PairingList,
  UnmonitoredList,
} from "@overwatch/protocol";
import { audit } from "../actions/engine.ts";
import type { AppDeps } from "../app.ts";
import { dismissedDiscoveries } from "../db/schema.ts";
import { computeUnmonitored } from "../discovery.ts";
import { renderInstallScript } from "../install-script.ts";
import { listHosts } from "../integrations/daemons/hosts.ts";
import { approvePairing, createPairing, listPending, pollPairing, rejectPairing } from "../pairing.ts";
import { unpackSnapshots } from "../attention.ts";
import { toJson } from "../json.ts";
import { actorOf, PUBLIC } from "./guards.ts";
import { allSnapshots } from "../overview.ts";

const SECRET_HEADER = /^Bearer ([A-Za-z0-9_-]{43})$/;
const BootstrapFile = z.string().regex(/^[a-z0-9_-]+(\.sig|\.sha256)?$/);

export function unmonitoredFor(deps: AppDeps) {
  const now = deps.now();
  const hs = listHosts(deps.db, now, deps.releases);
  return computeUnmonitored({
    enrolled: hs.map((h) => ({
      name: h.row.name,
      hostname: h.sections.host?.hostname ?? null,
      ips: h.sections.tailscale?.ok ? h.sections.tailscale.self.ips : [],
    })),
    snapshots: unpackSnapshots(allSnapshots(deps.db, deps.runtimes)),
    dismissed: new Set(
      deps.db
        .select()
        .from(dismissedDiscoveries)
        .all()
        .map((d) => d.key),
    ),
    publicUrl: deps.env.publicUrl,
    lanes: deps.env.site.lanes,
  });
}

export const onboardingRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const { db } = deps;

  // ---- daemon side (no host token: the pairing secret authenticates) ----
  app.post(
    "/api/daemon/v1/pair",
    { ...PUBLIC, schema: { body: PairRequest, response: { 200: PairResponse, 429: ApiError } } },
    async (req) => {
      const now = deps.now();
      const pairingId = createPairing(db, req.body, req.ip, now);
      deps.bus.emit("pairing", pairingId, now);
      return { pairingId };
    },
  );

  app.get(
    "/api/daemon/v1/pair/:pairingId",
    {
      ...PUBLIC,
      schema: {
        params: z.object({ pairingId: PairingIdParam.shape.id }),
        response: { 200: PairStatus, 401: ApiError, 404: ApiError },
      },
    },
    async (req, reply) => {
      const m = SECRET_HEADER.exec(req.headers.authorization ?? "");
      if (!m?.[1])
        return reply.status(401).send({ statusCode: 401, error: "Unauthorized", message: "Pairing secret required" });
      const status = pollPairing(db, req.params.pairingId, m[1], deps.env.publicUrl, deps.now());
      if (status.status !== "pending") deps.bus.emit("pairing", req.params.pairingId, deps.now());
      return status;
    },
  );

  // ---- public signed release files for first installs ----
  app.get(
    "/api/daemon/v1/bootstrap/:file",
    { ...PUBLIC, schema: { params: z.object({ file: BootstrapFile }) } },
    async (req, reply) => {
      const m = /^(.+?)(\.sig|\.sha256)?$/.exec(req.params.file);
      const target = DaemonTarget.safeParse(m?.[1]);
      const rel = target.success ? deps.releases.bootstrap(target.data) : null;
      if (!rel)
        return reply
          .status(404)
          .send({ statusCode: 404, error: "Not Found", message: "No mirrored release for that target" });
      // The release signature binds this version + target + sha256; the installer reads the version here.
      void reply.header("x-overwatch-version", rel.version);
      if (m?.[2] === ".sha256") return reply.type("text/plain").send(`${rel.sha256}\n`);
      return reply
        .type(m?.[2] === ".sig" ? "text/plain" : "application/octet-stream")
        .send(createReadStream(m?.[2] === ".sig" ? rel.sigPath : rel.path));
    },
  );

  app.get("/install.sh", PUBLIC, async (_req, reply) => {
    if (!deps.releasePubkey) {
      return reply.status(503).type("text/plain").send("installer unavailable: release public key not configured\n");
    }
    return reply
      .type("text/x-shellscript")
      .send(
        renderInstallScript(deps.env.publicUrl, deps.releasePubkey, { insecure: deps.env.nodeEnv !== "production" }),
      );
  });

  // ---- owner side ----
  app.get("/api/pairings", { schema: { response: { 200: PairingList } } }, async () => ({
    pairings: listPending(db, deps.now()),
  }));

  app.post(
    "/api/pairings/:id/approve",
    {
      schema: {
        params: PairingIdParam,
        body: ApprovePairingRequest,
        response: { 200: z.object({ hostId: z.string(), name: z.string() }), 404: ApiError, 409: ApiError },
      },
    },
    async (req) => {
      const now = deps.now();
      const r = approvePairing(db, req.params.id, req.body, now);
      audit(db, {
        at: now,
        actor: actorOf(req),
        kind: "pair",
        summary: `Approved pairing of ${r.name}`,
        payload: toJson({ pairingId: req.params.id, hostId: r.hostId, roles: r.roles, executor: r.executor }),
      });
      deps.bus.emit("pairing", req.params.id, now);
      deps.bus.emit("host", r.hostId, now);
      return { hostId: r.hostId, name: r.name };
    },
  );

  app.post(
    "/api/pairings/:id/reject",
    {
      schema: {
        params: PairingIdParam,
        response: { 200: z.object({ ok: z.literal(true) }), 404: ApiError, 409: ApiError },
      },
    },
    async (req) => {
      const now = deps.now();
      const hostname = rejectPairing(db, req.params.id, now);
      audit(db, {
        at: now,
        actor: actorOf(req),
        kind: "pair",
        summary: `Rejected pairing of ${hostname}`,
        payload: toJson({ pairingId: req.params.id }),
      });
      deps.bus.emit("pairing", req.params.id, now);
      return { ok: true as const };
    },
  );

  app.get("/api/discovery/unmonitored", { schema: { response: { 200: UnmonitoredList } } }, async () => ({
    items: unmonitoredFor(deps),
  }));

  app.post(
    "/api/discovery/unmonitored/:key/dismiss",
    { schema: { params: DiscoveryKeyParam, response: { 200: z.object({ ok: z.literal(true) }) } } },
    async (req) => {
      const now = deps.now();
      db.insert(dismissedDiscoveries).values({ key: req.params.key, dismissedAt: now }).onConflictDoNothing().run();
      audit(db, {
        at: now,
        actor: actorOf(req),
        kind: "dismiss",
        summary: `Dismissed discovery ${req.params.key}`,
        payload: toJson({ key: req.params.key }),
      });
      return { ok: true as const };
    },
  );
};
