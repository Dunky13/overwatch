import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { eq } from "drizzle-orm";
import { IgnoredVolumes, IgnoreVolumeRequest } from "@overwatch/protocol";
import type { AppDeps } from "../app.ts";
import type { Db } from "../db/client.ts";
import { ignoredVolumes } from "../db/schema.ts";

const list = (db: Db) => ({
  keys: db
    .select({ key: ignoredVolumes.key })
    .from(ignoredVolumes)
    .orderBy(ignoredVolumes.key)
    .all()
    .map((r) => r.key),
});

export const storageRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const { db } = deps;

  app.get("/api/storage/ignored", { schema: { response: { 200: IgnoredVolumes } } }, async () => list(db));

  // A view preference, not an infrastructure change, so it is not audited (see docs/spec.md).
  app.post(
    "/api/storage/ignored",
    { schema: { body: IgnoreVolumeRequest, response: { 200: IgnoredVolumes } } },
    async (req) => {
      const { key, ignored } = req.body;
      if (ignored) db.insert(ignoredVolumes).values({ key, ignoredAt: deps.now() }).onConflictDoNothing().run();
      else db.delete(ignoredVolumes).where(eq(ignoredVolumes.key, key)).run();
      deps.bus.emit("storage", key, deps.now());
      return list(db);
    },
  );
};
