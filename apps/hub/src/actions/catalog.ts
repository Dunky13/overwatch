import { z } from "zod";
import type { CommunityScriptApp } from "@overwatch/protocol";
import { createHttpClient, type FetchLike } from "../http.ts";

// Shape of one entry of community-scripts frontend/public/json/<slug>.json (subset used here).
const AppMeta = z.looseObject({
  slug: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  description: z.string().nullish(),
  type: z.string(),
  interface_port: z.number().int().nullish(),
});
const CatalogDoc = z.array(AppMeta);

export type Catalog = {
  list(): Promise<z.infer<typeof CommunityScriptApp>[]>;
  get(slug: string): Promise<z.infer<typeof CommunityScriptApp> | null>;
};

const TTL_MS = 3600_000;

// `url` returns a JSON array of community-scripts app metadata documents.
export function createCatalog(url: string, fetch: FetchLike, now: () => Date): Catalog {
  const u = new URL(url);
  const http = createHttpClient({ baseUrl: u.origin, headers: () => ({}), fetch });
  let cache: { at: number; apps: z.infer<typeof CommunityScriptApp>[] } | null = null;
  const load = async () => {
    if (!cache || now().getTime() - cache.at > TTL_MS) {
      const docs = await http.get(u.pathname, CatalogDoc, Object.fromEntries(u.searchParams));
      cache = {
        at: now().getTime(),
        apps: docs.map((d) => ({
          slug: d.slug,
          name: d.name,
          description: d.description ?? null,
          type: d.type,
          port: d.interface_port ?? null,
        })),
      };
    }
    return cache.apps;
  };
  return {
    list: load,
    get: async (slug) => (await load()).find((a) => a.slug === slug) ?? null,
  };
}
