import { fileURLToPath } from "node:url";
import { daemonSections } from "../src/db/schema.ts";
import type { Db } from "../src/db/client.ts";
import { buildApp, type AppDeps } from "../src/app.ts";
import { ACTIONS } from "../src/actions/registry.ts";
import { createCatalog } from "../src/actions/catalog.ts";
import { devAuthenticator } from "../src/auth.ts";
import { migrateDb, openDb } from "../src/db/client.ts";
import { parseEnv, type Env } from "../src/env.ts";
import { EventBus } from "../src/events.ts";
import type { FetchInit, FetchLike } from "../src/http.ts";
import { createReleaseStore } from "../src/releases.ts";
import { createRuntimes } from "../src/integrations/registry.ts";

export const migrationsDir = fileURLToPath(new URL("../drizzle", import.meta.url));
export const templatesDir = fileURLToPath(new URL("../src/catalog/k8s", import.meta.url));

export const baseEnv: Record<string, string> = {
  DATABASE_PATH: ":memory:",
  PUBLIC_URL: "http://localhost:8787",
  OVERWATCH_DEV_AUTH: "1",
};

export const fullEnv: Record<string, string> = {
  ...baseEnv,
  PROXMOX_URL: "https://pve.test:8006",
  PROXMOX_TOKEN_ID: "root@pam!overwatch",
  PROXMOX_TOKEN_SECRET: "pve-secret",
  OPNSENSE_URL: "https://opn.test",
  OPNSENSE_KEY: "key",
  OPNSENSE_SECRET: "secret",
  TAILSCALE_TAILNET: "example.ts.net",
  TAILSCALE_OAUTH_CLIENT_ID: "cid",
  TAILSCALE_OAUTH_CLIENT_SECRET: "csecret",
  K8S_API_URL: "https://k8s.test:6443",
  K8S_TOKEN: "k8s-token",
  COMMUNITY_SCRIPTS_CATALOG_URL: "https://catalog.test/apps.json",
  SITE_LOCAL_DNS: "unbound",
  SITE_CADDY_IP: "10.100.1.1",
  SITE_VZDUMP_JOB: "backup-1",
  SITE_LANES: '[{"node":"pve","vlan":6,"bridge":"vmbr2"}]',
};

export function seedSection(db: Db, hostId: string, section: string, data: unknown): void {
  const row = { hostId, section, data: JSON.stringify(data), reportedAt: new Date(), receivedAt: new Date() };
  db.insert(daemonSections)
    .values(row)
    .onConflictDoUpdate({ target: [daemonSections.hostId, daemonSections.section], set: row })
    .run();
}

export const pveInfo = {
  hostname: "pve",
  os: "linux",
  osVersion: "13",
  kernel: "6",
  arch: "x86_64",
  model: null,
  cpuCount: 8,
  memTotalBytes: 1,
  bootTime: "2026-01-01T00:00:00Z",
  daemonVersion: "0.1.5",
  roles: ["pve"],
};

// Pretends the PVE daemon reported itself and its script mirror.
export function seedMirror(db: Db, hostId: string, apps: string[], info: object = {}): void {
  seedSection(db, hostId, "host", { ...pveInfo, ...info });
  seedSection(db, hostId, "executorCatalog", { ok: true, scriptsDir: "/usr/local/community-scripts", apps });
}

export type Call = { method: string; url: string; body: string | undefined };
export type Handler = (call: Call) => { status?: number; body: unknown } | undefined;

// Fetch double: records every call and answers from `handler`; unhandled calls fail the test loudly.
export function fakeFetch(handler: Handler) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url: string, init: FetchInit) => {
    const call = { method: init.method, url, body: typeof init.body === "string" ? init.body : undefined };
    calls.push(call);
    const r = handler(call);
    if (!r) throw new Error(`unexpected request ${init.method} ${url}`);
    const status = r.status ?? 200;
    return {
      ok: status < 400,
      status,
      text: async () => JSON.stringify(r.body),
      arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(r.body)).buffer,
    };
  };
  return { fn, calls };
}

export async function makeApp(
  opts: { env?: Record<string, string>; fetch?: FetchLike; now?: () => Date; overrides?: Partial<AppDeps> } = {},
) {
  const env: Env = parseEnv(opts.env ?? baseEnv);
  const { db, sqlite } = openDb(":memory:");
  migrateDb(db, migrationsDir);
  const fetch =
    opts.fetch ??
    (async () => {
      throw new Error("network call not expected");
    });
  const bus = new EventBus();
  const now = opts.now ?? (() => new Date());
  const releases = createReleaseStore(env.releasesDir);
  const runtimes = createRuntimes({ env, db, fetch, bus, now, releases });
  const deps: AppDeps = {
    env,
    db,
    fetch,
    bus,
    now,
    runtimes,
    actions: ACTIONS,
    releases,
    releasePubkey: "A7D+qe69hWecZEPDSNF8bUOH5Qk6Yy9oKjO3eMbwOmI=",
    auth: devAuthenticator,
    sleep: async () => {},
    catalog: env.catalogUrl ? createCatalog(env.catalogUrl, fetch, now) : null,
    k8sTemplatesDir: templatesDir,
    ...opts.overrides,
  };
  const app = await buildApp(deps);
  return { app, db, sqlite, deps, env, runtimes };
}
