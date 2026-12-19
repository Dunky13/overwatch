import type { FastifyRequest } from "fastify";
import type { AuthUser } from "../auth.ts";
import type { HostRow } from "../integrations/daemons/hosts.ts";

// Route-level auth, decided by the matched route (never by string-matching the request URL):
//   owner (default, deny-by-default) - signed-in owner session
//   host                             - per-host bearer token (daemon routes)
//   public                           - explicit allowlist (health, pairing, bootstrap, install.sh, auth callbacks)
export type RouteAuth = "owner" | "host" | "public";

declare module "fastify" {
  interface FastifyContextConfig {
    auth?: RouteAuth;
  }
  interface FastifyRequest {
    user: AuthUser | null;
    daemonHost: HostRow | null;
  }
}

export const PUBLIC = { config: { auth: "public" } } as const;
export const HOST = { config: { auth: "host" } } as const;

export const actorOf = (req: FastifyRequest): string => req.user?.email ?? "unknown";

export function hostOf(req: FastifyRequest): HostRow {
  if (!req.daemonHost) throw new Error("host-token auth did not run for this route");
  return req.daemonHost;
}
