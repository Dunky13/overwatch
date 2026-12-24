import { z } from "zod";
import { Bridge, Severity } from "@overwatch/protocol";
import { parseJson } from "./json.ts";

const ForgeConfig = z.object({
  name: z.string().min(1),
  kind: z.enum(["forgejo", "github"]),
  url: z.url(),
  tokenEnv: z.string().min(1),
});
export type ForgeConfig = z.infer<typeof ForgeConfig>;

// Empty strings in env files mean "unset".
const optional = z.string().trim().min(1).optional();
const flag = z
  .string()
  .optional()
  .transform((v) => v === "1" || v === "true");

// One place new containers can go. The identity convention ties all four together: CTID LNN <-> 10.100.L.NN <->
// 02:ab:cd:00:0L:NN on VLAN L, so L has one digit.
const Lane = z.object({
  node: z.string().regex(/^[A-Za-z0-9-]{1,63}$/),
  vlan: z.number().int().min(1).max(9),
  bridge: Bridge,
});
export type Lane = z.infer<typeof Lane>;
const lanesJson = z.string().transform((text, ctx) => {
  try {
    const lanes = parseJson(text, z.array(Lane).min(1));
    if (
      new Set(lanes.map((l) => l.vlan)).size !== lanes.length ||
      new Set(lanes.map((l) => l.node)).size !== lanes.length
    )
      throw new Error("each node and each VLAN may appear once");
    return lanes;
  } catch (e) {
    ctx.addIssue({
      code: "custom",
      message: `SITE_LANES must be a JSON array of {node, vlan, bridge}: ${e instanceof Error ? e.message : String(e)}`,
    });
    return z.NEVER;
  }
});

const forgesJson = z.string().transform((text, ctx) => {
  try {
    return parseJson(text, z.array(ForgeConfig));
  } catch (e) {
    ctx.addIssue({
      code: "custom",
      message: `FORGES must be a JSON array of {name, kind, url, tokenEnv}: ${e instanceof Error ? e.message : String(e)}`,
    });
    return z.NEVER;
  }
});

const AuthEnv = z.object({
  OIDC_ISSUER: z.string().trim().min(1),
  OIDC_CLIENT_ID: z.string().trim().min(1),
  OIDC_CLIENT_SECRET: z.string().trim().min(1),
  OWNER_EMAIL: z.string().trim().min(1),
  BETTER_AUTH_SECRET: z.string().min(32),
});

export const RawEnv = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  DATABASE_PATH: z.string().min(1),
  PUBLIC_URL: z.url(),
  WEB_DIST: optional,
  OIDC_ISSUER: optional,
  OIDC_CLIENT_ID: optional,
  OIDC_CLIENT_SECRET: optional,
  OWNER_EMAIL: optional,
  BETTER_AUTH_SECRET: z.string().min(32).optional(),
  OVERWATCH_DEV_AUTH: flag,
  OVERWATCH_DRY_RUN: z.string().optional(),
  PROXMOX_URL: optional,
  PROXMOX_TOKEN_ID: optional,
  PROXMOX_TOKEN_SECRET: optional,
  PROXMOX_NODE: optional,
  PROXMOX_CA_FILE: optional,
  OPNSENSE_URL: optional,
  OPNSENSE_KEY: optional,
  OPNSENSE_SECRET: optional,
  OPNSENSE_CA_FILE: optional,
  FORGES: forgesJson.optional(),
  K8S_API_URL: optional,
  K8S_TOKEN: optional,
  K8S_CA_FILE: optional,
  K8S_POOL_LABEL: z.string().default("overwatch.example.net/pool"),
  TAILSCALE_TAILNET: optional,
  TAILSCALE_OAUTH_CLIENT_ID: optional,
  TAILSCALE_OAUTH_CLIENT_SECRET: optional,
  TAILSCALE_API_URL: z.url().default("https://api.tailscale.com"),
  DAEMON_RELEASE_REPO: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/)
    .optional(),
  DAEMON_RELEASE_FORGE: optional,
  // GitOps repo of the cluster (system-upgrade-controller Plans). Upgrades are opened as PRs there, with a token
  // that may write to that repo only; the read-only forge token is never used for writes.
  CLUSTER_GITOPS_REPO: z
    .string()
    .trim()
    .regex(/^[\w.-]+\/[\w.-]+$/, "owner/repo")
    .optional(),
  CLUSTER_GITOPS_FORGE: optional,
  CLUSTER_GITOPS_TOKEN: optional,
  CLUSTER_GITOPS_PLANS_PATH: z.string().trim().default("infrastructure/system-upgrade/plans.yaml"),
  DAEMON_RELEASES_DIR: z.string().default("/var/lib/overwatch/daemon-releases"),
  OVERWATCH_MDNS: z.string().optional(),
  TRUST_PROXY: flag,
  RELEASE_PUBKEY_FILE: optional,
  COMMUNITY_SCRIPTS_CATALOG_URL: z.url().optional(),
  SITE_DOMAIN: z.string().default("example.net"),
  SITE_ACCESS_LIST: z.string().default("LAN and VPN"),
  SITE_CADDY_SECTION: z.string().default("Homelab"),
  // Proxmox nodes new containers can be launched on, each with its VLAN and the bridge that carries it.
  SITE_LANES: lanesJson.default([
    { node: "proxmox", vlan: 6, bridge: "vmbr2" },
    { node: "pve2", vlan: 8, bridge: "vmbr0" },
  ]),
  // Where the latest release of an app is looked up (public data, no token).
  GITHUB_API_URL: z.url({ protocol: /^https?$/ }).default("https://api.github.com"),
  // How published hostnames resolve. "wildcard": a DNS wildcard (*.example.net via Cloudflare, verified 2026-12-14)
  // already covers every new subdomain, so no record is written. "unbound": add a per-app Unbound host override
  // pointing at SITE_CADDY_IP (split-horizon setups).
  SITE_LOCAL_DNS: z.enum(["wildcard", "unbound"]).default("wildcard"),
  SITE_CADDY_IP: z.ipv4().optional(), // required with SITE_LOCAL_DNS=unbound: the OPNsense/Caddy listener
  SITE_VZDUMP_JOB: optional,
  PRINTER_URL: z
    .url({ protocol: /^http$/, error: "PRINTER_URL must be an http:// URL (IPP and HP LEDM are read over plain http)" })
    .optional(),
  PRINT_QUEUE: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  SCANNER_URL: z.url({ protocol: /^http$/ }).optional(),
  // A Prusa 3D printer's PrusaLink (base URL, no path) and its API key.
  PRUSALINK_URL: z.url({ protocol: /^https?$/ }).optional(),
  PRUSALINK_API_KEY: optional,
  // Phone alerts through Home Assistant: new Attention items go to notify.<ALERT_NOTIFY_SERVICE>.
  HA_URL: z.url({ protocol: /^https?$/ }).optional(),
  HA_TOKEN: optional,
  ALERT_NOTIFY_SERVICE: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/, "ALERT_NOTIFY_SERVICE is a Home Assistant notify service name, e.g. mobile_app_pixel")
    .optional(),
  ALERT_MIN_SEVERITY: Severity.default("warn"),
});

export type Env = {
  nodeEnv: "development" | "production" | "test";
  host: string;
  port: number;
  databasePath: string;
  publicUrl: string;
  webDist: string | undefined;
  devAuth: boolean;
  oidc: { issuer: string; clientId: string; clientSecret: string; ownerEmail: string; secret: string } | null;
  dryRun: boolean;
  proxmox: {
    url: string;
    tokenId: string;
    tokenSecret: string;
    node: string | undefined;
    caFile: string | undefined;
  } | null;
  opnsense: { url: string; key: string; secret: string; caFile: string | undefined } | null;
  forges: { config: ForgeConfig; token: string | undefined }[];
  k8s: { url: string; token: string; caFile: string | undefined; poolLabel: string } | null;
  tailscale: { tailnet: string; clientId: string; clientSecret: string; apiUrl: string } | null;
  mdns: boolean;
  trustProxy: boolean;
  releasePubkeyFile: string | undefined;
  releasesDir: string;
  // Forgejo repo whose daemon-v* releases are mirrored; null = mirror disabled.
  releases: { repo: string; forge: { config: ForgeConfig; token: string | undefined } } | null;
  gitops: { repo: string; url: string; token: string; plansPath: string } | null;
  catalogUrl: string | undefined;
  githubApiUrl: string;
  site: {
    domain: string;
    accessList: string;
    caddySection: string;
    lanes: Lane[];
    localDns: "wildcard" | "unbound";
    caddyIp: string | undefined;
    vzdumpJob: string | undefined;
  };
  // CUPS queue on this host; null = printing disabled (the Print routes answer 503).
  print: { queue: string } | null;
  // The printer itself (IPP :631, HP LEDM :80) for the status panel; null = no printer integration.
  printer: { url: string } | null;
  // eSCL base URL of the scanner (plain HTTP on the LAN); null = scanning disabled.
  scan: { url: string } | null;
  // Prusa 3D printer over PrusaLink; null = no 3D printer panel.
  printer3d: { url: string; apiKey: string } | null;
  // Phone alerts via a Home Assistant notify service; null = alerts off.
  alerts: { haUrl: string; haToken: string; service: string; minSeverity: Severity } | null;
  // Names of env vars that are partially set, per integration (for "not configured" reasons).
  partial: Record<string, string[]>;
};

function group<K extends string>(vals: Record<K, string | undefined>, required: K[], names: Record<K, string>) {
  const missing = required.filter((k) => vals[k] === undefined).map((k) => names[k]);
  return { complete: missing.length === 0, missing, any: required.some((k) => vals[k] !== undefined) };
}

export function parseEnv(raw: Record<string, string | undefined>): Env {
  // Empty values in env files mean "unset".
  const set = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined && v.trim() !== ""));
  const result = RawEnv.safeParse(set);
  if (!result.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(result.error)}`);
  }
  const e = result.data;
  const prod = e.NODE_ENV === "production";

  if (e.OVERWATCH_DEV_AUTH && prod) {
    throw new Error("OVERWATCH_DEV_AUTH=1 is not allowed with NODE_ENV=production");
  }
  if (e.SITE_LOCAL_DNS === "unbound" && !e.SITE_CADDY_IP) {
    throw new Error("SITE_LOCAL_DNS=unbound needs SITE_CADDY_IP (the address the Unbound overrides point at)");
  }

  if (prod && !e.PUBLIC_URL.startsWith("https://")) {
    throw new Error("PUBLIC_URL must be an https:// URL when NODE_ENV=production");
  }

  let oidc: Env["oidc"] = null;
  if (!e.OVERWATCH_DEV_AUTH) {
    const parsed = AuthEnv.safeParse(set);
    if (!parsed.success) {
      const missing = parsed.error.issues.map((i) => i.path.join("."));
      throw new Error(
        `Missing required auth config (set OVERWATCH_DEV_AUTH=1 for local development): ${missing.join(", ")}`,
      );
    }
    const a = parsed.data;
    oidc = {
      issuer: a.OIDC_ISSUER,
      clientId: a.OIDC_CLIENT_ID,
      clientSecret: a.OIDC_CLIENT_SECRET,
      ownerEmail: a.OWNER_EMAIL.toLowerCase(),
      secret: a.BETTER_AUTH_SECRET,
    };
  }

  const partial: Record<string, string[]> = {};
  const pve = group({ u: e.PROXMOX_URL, i: e.PROXMOX_TOKEN_ID, s: e.PROXMOX_TOKEN_SECRET }, ["u", "i", "s"], {
    u: "PROXMOX_URL",
    i: "PROXMOX_TOKEN_ID",
    s: "PROXMOX_TOKEN_SECRET",
  });
  if (pve.any && !pve.complete) partial.proxmox = pve.missing;
  const opn = group({ u: e.OPNSENSE_URL, k: e.OPNSENSE_KEY, s: e.OPNSENSE_SECRET }, ["u", "k", "s"], {
    u: "OPNSENSE_URL",
    k: "OPNSENSE_KEY",
    s: "OPNSENSE_SECRET",
  });
  if (opn.any && !opn.complete) partial.opnsense = opn.missing;
  const k8s = group({ u: e.K8S_API_URL, t: e.K8S_TOKEN }, ["u", "t"], { u: "K8S_API_URL", t: "K8S_TOKEN" });
  if (k8s.any && !k8s.complete) partial.k3s = k8s.missing;
  const ts = group(
    { n: e.TAILSCALE_TAILNET, i: e.TAILSCALE_OAUTH_CLIENT_ID, s: e.TAILSCALE_OAUTH_CLIENT_SECRET },
    ["n", "i", "s"],
    { n: "TAILSCALE_TAILNET", i: "TAILSCALE_OAUTH_CLIENT_ID", s: "TAILSCALE_OAUTH_CLIENT_SECRET" },
  );
  if (ts.any && !ts.complete) partial.tailscale = ts.missing;
  const p3d = group({ u: e.PRUSALINK_URL, k: e.PRUSALINK_API_KEY }, ["u", "k"], {
    u: "PRUSALINK_URL",
    k: "PRUSALINK_API_KEY",
  });
  if (p3d.any && !p3d.complete) partial.printer3d = p3d.missing;
  const alerts = group({ u: e.HA_URL, t: e.HA_TOKEN, s: e.ALERT_NOTIFY_SERVICE }, ["u", "t", "s"], {
    u: "HA_URL",
    t: "HA_TOKEN",
    s: "ALERT_NOTIFY_SERVICE",
  });
  if (alerts.any && !alerts.complete) partial.alerts = alerts.missing;

  const forges = (e.FORGES ?? []).map((config) => ({ config, token: set[config.tokenEnv]?.trim() }));
  let releaseConfig: Env["releases"] = null;
  if (e.DAEMON_RELEASE_REPO) {
    const forge = forges.find((f) =>
      e.DAEMON_RELEASE_FORGE ? f.config.name === e.DAEMON_RELEASE_FORGE : f.config.kind === "forgejo",
    );
    if (!forge || forge.config.kind !== "forgejo") {
      throw new Error("DAEMON_RELEASE_REPO needs a forgejo entry in FORGES (select it with DAEMON_RELEASE_FORGE)");
    }
    releaseConfig = { repo: e.DAEMON_RELEASE_REPO, forge };
  }

  let gitopsConfig: Env["gitops"] = null;
  if (e.CLUSTER_GITOPS_REPO) {
    const forge = forges.find((f) =>
      e.CLUSTER_GITOPS_FORGE ? f.config.name === e.CLUSTER_GITOPS_FORGE : f.config.kind === "forgejo",
    );
    if (!forge || forge.config.kind !== "forgejo")
      throw new Error("CLUSTER_GITOPS_REPO needs a forgejo entry in FORGES (select it with CLUSTER_GITOPS_FORGE)");
    if (!e.CLUSTER_GITOPS_TOKEN) throw new Error("CLUSTER_GITOPS_REPO needs CLUSTER_GITOPS_TOKEN (write access to it)");
    gitopsConfig = {
      repo: e.CLUSTER_GITOPS_REPO,
      url: forge.config.url.replace(/\/$/, ""),
      token: e.CLUSTER_GITOPS_TOKEN,
      plansPath: e.CLUSTER_GITOPS_PLANS_PATH,
    };
  }

  return {
    nodeEnv: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    databasePath: e.DATABASE_PATH,
    publicUrl: e.PUBLIC_URL.replace(/\/$/, ""),
    webDist: e.WEB_DIST,
    devAuth: e.OVERWATCH_DEV_AUTH,
    oidc,
    dryRun: e.OVERWATCH_DRY_RUN !== "false",
    proxmox:
      pve.complete && e.PROXMOX_URL && e.PROXMOX_TOKEN_ID && e.PROXMOX_TOKEN_SECRET
        ? {
            url: e.PROXMOX_URL,
            tokenId: e.PROXMOX_TOKEN_ID,
            tokenSecret: e.PROXMOX_TOKEN_SECRET,
            node: e.PROXMOX_NODE,
            caFile: e.PROXMOX_CA_FILE,
          }
        : null,
    opnsense:
      opn.complete && e.OPNSENSE_URL && e.OPNSENSE_KEY && e.OPNSENSE_SECRET
        ? { url: e.OPNSENSE_URL, key: e.OPNSENSE_KEY, secret: e.OPNSENSE_SECRET, caFile: e.OPNSENSE_CA_FILE }
        : null,
    forges,
    k8s:
      k8s.complete && e.K8S_API_URL && e.K8S_TOKEN
        ? { url: e.K8S_API_URL, token: e.K8S_TOKEN, caFile: e.K8S_CA_FILE, poolLabel: e.K8S_POOL_LABEL }
        : null,
    tailscale:
      ts.complete && e.TAILSCALE_TAILNET && e.TAILSCALE_OAUTH_CLIENT_ID && e.TAILSCALE_OAUTH_CLIENT_SECRET
        ? {
            tailnet: e.TAILSCALE_TAILNET,
            clientId: e.TAILSCALE_OAUTH_CLIENT_ID,
            clientSecret: e.TAILSCALE_OAUTH_CLIENT_SECRET,
            apiUrl: e.TAILSCALE_API_URL.replace(/\/$/, ""),
          }
        : null,
    mdns: e.OVERWATCH_MDNS !== "false",
    trustProxy: e.TRUST_PROXY,
    releasePubkeyFile: e.RELEASE_PUBKEY_FILE,
    releasesDir: e.DAEMON_RELEASES_DIR,
    releases: releaseConfig,
    gitops: gitopsConfig,
    catalogUrl: e.COMMUNITY_SCRIPTS_CATALOG_URL,
    githubApiUrl: e.GITHUB_API_URL.replace(/\/$/, ""),
    site: {
      domain: e.SITE_DOMAIN,
      accessList: e.SITE_ACCESS_LIST,
      caddySection: e.SITE_CADDY_SECTION,
      lanes: e.SITE_LANES,
      localDns: e.SITE_LOCAL_DNS,
      caddyIp: e.SITE_CADDY_IP,
      vzdumpJob: e.SITE_VZDUMP_JOB,
    },
    print: e.PRINT_QUEUE ? { queue: e.PRINT_QUEUE } : null,
    printer: e.PRINTER_URL ? { url: e.PRINTER_URL } : null,
    scan: e.SCANNER_URL ? { url: e.SCANNER_URL.replace(/\/+$/, "") } : null,
    printer3d:
      e.PRUSALINK_URL && e.PRUSALINK_API_KEY
        ? { url: e.PRUSALINK_URL.replace(/\/+$/, ""), apiKey: e.PRUSALINK_API_KEY }
        : null,
    alerts:
      e.HA_URL && e.HA_TOKEN && e.ALERT_NOTIFY_SERVICE
        ? {
            haUrl: e.HA_URL.replace(/\/+$/, ""),
            haToken: e.HA_TOKEN,
            service: e.ALERT_NOTIFY_SERVICE,
            minSeverity: e.ALERT_MIN_SEVERITY,
          }
        : null,
    partial,
  };
}
