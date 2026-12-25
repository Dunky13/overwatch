import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { ACTIONS } from "./actions/registry.ts";
import { recoverInterrupted } from "./actions/engine.ts";
import { createCatalog } from "./actions/catalog.ts";
import { actionContext, type AppDeps, buildApp } from "./app.ts";
import { refreshAppReleases } from "./appReleases.ts";
import { createAuthenticator, devAuthenticator } from "./auth.ts";
import { migrateDb, openDb } from "./db/client.ts";
import { parseEnv } from "./env.ts";
import { EventBus } from "./events.ts";
import { pruneTraces } from "./traces.ts";
import { createAlerts } from "./alerts.ts";
import { createHomeAssistant } from "./homeassistant.ts";
import { buildOverview } from "./overview.ts";
import { defaultFetch } from "./http.ts";
import { createRuntimes, startScheduler } from "./integrations/registry.ts";
import { readPublicKey } from "./install-script.ts";
import { advertiseHub } from "./mdns.ts";
import { createReleaseMirror, createReleaseStore } from "./releases.ts";
import { createRouteFollower } from "./routeFollow.ts";
import { rollupAndPrune } from "./metrics.ts";

let env;
try {
  env = parseEnv(process.env);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}

// Works both from src/ (tsx) and from the bundled dist/server.js: apps/hub/{drizzle,src/catalog}.
const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const pick = (...candidates: string[]) => candidates.find((c) => existsSync(c)) ?? candidates[0] ?? "";
const migrationsDir = pick(here("../drizzle"), here("../../drizzle"));
const k8sTemplatesDir = pick(here("./catalog/k8s"), here("../src/catalog/k8s"));

// A relative DATABASE_PATH is relative to the hub package, not to whatever directory the process was started in
// (a different cwd silently meant a different, empty database).
const databasePath = env.databasePath === ":memory:" ? env.databasePath : resolve(here("../"), env.databasePath);
console.log(`database: ${databasePath}`);
const { db, sqlite } = openDb(databasePath);
migrateDb(db, migrationsDir);
const interrupted = recoverInterrupted(db, new Date());
if (interrupted > 0) console.warn(`marked ${interrupted} interrupted action execution(s) as failed`);

const bus = new EventBus();
const now = () => new Date();
const releases = createReleaseStore(env.releasesDir, (m) => console.error(m));
const releasePubkey = readPublicKey(env.releasePubkeyFile ?? here("../../../daemon/release-pubkey.txt"));
if (env.releases && !releasePubkey) {
  console.error(
    "daemon release mirror is configured but the release public key is missing (daemon/release-pubkey.txt or RELEASE_PUBKEY_FILE)",
  );
  process.exit(1);
}
const mirror = createReleaseMirror(env);
const runtimes = createRuntimes({ env, db, fetch: defaultFetch, bus, now, releases });
const stopPolling = startScheduler(runtimes);
const prune = () => {
  rollupAndPrune(db, Date.now());
  pruneTraces(db, Date.now());
};
prune();
const pruneTimer = setInterval(prune, 5 * 60_000);

// Alerts start after the first integration polls have had time to land, then run every minute.
const ha = env.alerts
  ? createHomeAssistant({ url: env.alerts.haUrl, token: env.alerts.haToken, fetch: defaultFetch })
  : null;
const alerts =
  env.alerts && ha
    ? createAlerts({
        db,
        now,
        publicUrl: env.publicUrl,
        config: { service: env.alerts.service, minSeverity: env.alerts.minSeverity },
        notify: (service, n) => ha.notify(service, n),
        attention: () => buildOverview(db, runtimes, now(), env.dryRun, env.site.lanes, releases).attention,
        log: (m) => console.warn(m),
      })
    : null;
let alertTimer: NodeJS.Timeout | undefined;
const alertStart = alerts
  ? setTimeout(() => {
      void alerts.run();
      alertTimer = setInterval(() => void alerts.run(), 60_000);
    }, 90_000)
  : undefined;

const deps: AppDeps = {
  env,
  db,
  fetch: defaultFetch,
  bus,
  now,
  runtimes,
  actions: ACTIONS,
  releases,
  releasePubkey,
  sleep: (ms) => sleep(ms),
  auth: env.devAuth ? devAuthenticator : createAuthenticator(env, db),
  catalog: env.catalogUrl ? createCatalog(env.catalogUrl, defaultFetch, now) : null,
  k8sTemplatesDir,
  scanDir: databasePath === ":memory:" ? undefined : join(dirname(databasePath), "scans"),
  alerts,
  logger: true,
};
const app = await buildApp(deps);

if (env.devAuth) app.log.warn("OVERWATCH_DEV_AUTH=1: authentication is bypassed (development only)");
app.log.info(`dry-run ${env.dryRun ? "ON (writes are only planned)" : "OFF (writes are LIVE)"}`);

const syncReleases = () =>
  mirror
    ?.sync()
    .catch((e: unknown) => app.log.error(`daemon release sync failed: ${e instanceof Error ? e.message : String(e)}`));
void syncReleases();
const releaseTimer = setInterval(() => void syncReleases(), 30 * 60_000);

// Latest releases of the installed apps. Each run asks for a few repositories: GitHub allows 60 anonymous requests an hour.
const syncAppReleases = () =>
  void refreshAppReleases(db, env.githubApiUrl, defaultFetch, now()).catch((e: unknown) =>
    app.log.warn(`app release check failed: ${e instanceof Error ? e.message : String(e)}`),
  );
syncAppReleases();
const appReleaseTimer = setInterval(syncAppReleases, 10 * 60_000);

const follower = createRouteFollower({
  db,
  ctx: actionContext(deps),
  bus,
  log: (m, ok) => (ok ? app.log.info(m) : app.log.error(m)),
});
const followTimer = setInterval(() => void follower.run(), 60_000);

const shutdown = async () => {
  stopMdns();
  clearInterval(releaseTimer);
  clearInterval(appReleaseTimer);
  clearInterval(followTimer);
  clearTimeout(alertStart);
  clearInterval(alertTimer);
  stopPolling();
  clearInterval(pruneTimer);
  await app.close();
  sqlite.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await app.listen({ host: env.host, port: env.port });
const stopMdns = env.mdns
  ? advertiseHub({ port: env.port, publicUrl: env.publicUrl, warn: (m) => app.log.warn(m) })
  : () => {};
