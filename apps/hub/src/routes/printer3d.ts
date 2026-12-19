import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { AppDeps } from "../app.ts";
import { discard, readCappedBody } from "../http.ts";
import { isThumbPath } from "../integrations/printer3d/index.ts";

const ThumbQuery = z.object({ path: z.string().max(512).refine(isThumbPath, "not a PrusaLink preview path") });
const MAX_BYTES = 2 * 1024 * 1024;
const IMAGE = /^image\/(png|jpeg|webp|qoi)$/;

/** The current job's preview image from PrusaLink, fetched with the hub's key so the browser never needs it. */
export const printer3dRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  app.get("/api/printer3d/thumbnail", { schema: { querystring: ThumbQuery } }, async (req, reply) => {
    const c = deps.env.printer3d;
    if (!c) return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "No 3D printer configured" });
    const fail = (message: string) => reply.status(502).send({ statusCode: 502, error: "Bad Gateway", message });
    // No redirects: the key header would follow one to another origin.
    const res = await deps
      .fetch(`${c.url}${req.query.path}`, {
        method: "GET",
        headers: { "x-api-key": c.apiKey, accept: "image/*" },
        signal: AbortSignal.timeout(8000),
        redirect: "manual",
      })
      .catch(() => null);
    if (!res) return fail("The printer did not answer");
    const type = res.headers?.get("content-type")?.split(";")[0]?.trim() ?? "";
    if (!res.ok || !IMAGE.test(type)) {
      await discard(res);
      return fail("The printer has no preview");
    }
    const body = await readCappedBody(res, MAX_BYTES, () => new Error("too large")).catch(() => null);
    if (!body) return fail("The preview is too large or could not be read");
    return reply
      .header("content-type", type)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "private, max-age=60")
      .send(body);
  });
};
