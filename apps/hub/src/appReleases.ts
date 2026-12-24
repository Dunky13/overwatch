import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./db/client.ts";
import { appReleases } from "./db/schema.ts";
import { createHttpClient, type FetchLike } from "./http.ts";
import { listHosts } from "./integrations/daemons/hosts.ts";

const RECHECK_MS = 6 * 3600_000;
// GitHub allows 60 anonymous requests an hour; the scheduler runs every 10 minutes.
const MAX_PER_RUN = 9;
const Release = z.looseObject({ tag_name: z.string().min(1).max(80), html_url: z.url({ protocol: /^https$/ }) });

export const stripV = (v: string) => v.trim().replace(/^v(?=\d)/i, "");

/** Looks up the latest release of every app the daemons report, oldest check first. Failures wait for the next turn. */
export async function refreshAppReleases(db: Db, apiUrl: string, fetch: FetchLike, now: Date): Promise<void> {
  const repos = new Set(
    listHosts(db, now).flatMap(({ sections: { guestUpdates: g } }) =>
      g?.ok ? g.guests.flatMap((x) => (x.app?.repo ? [x.app.repo] : [])) : [],
    ),
  );
  const known = new Map(
    db
      .select()
      .from(appReleases)
      .all()
      .map((r) => [r.repo, r.checkedAt.getTime()]),
  );
  for (const repo of known.keys()) if (!repos.has(repo)) db.delete(appReleases).where(eq(appReleases.repo, repo)).run();
  const due = [...repos]
    .filter((r) => now.getTime() - (known.get(r) ?? 0) >= RECHECK_MS)
    .toSorted((a, b) => (known.get(a) ?? 0) - (known.get(b) ?? 0))
    .slice(0, MAX_PER_RUN);
  const github = createHttpClient({
    baseUrl: apiUrl,
    headers: () => ({ accept: "application/vnd.github+json", "user-agent": "overwatch" }),
    fetch,
  });
  for (const repo of due) {
    const r = await github.get(`/repos/${repo}/releases/latest`, Release).catch(() => null);
    // A failed lookup keeps the version known before, so a GitHub hiccup does not hide an update.
    const row = { checkedAt: now, ...(r ? { version: stripV(r.tag_name), url: r.html_url } : {}) };
    db.insert(appReleases)
      .values({ repo, ...row })
      .onConflictDoUpdate({ target: appReleases.repo, set: row })
      .run();
  }
}
