import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { fromNodeHeaders } from "better-auth/node";
import { genericOAuth } from "better-auth/plugins";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "./db/client.ts";
import * as schema from "./db/schema.ts";
import type { Env } from "./env.ts";
import { PUBLIC } from "./routes/guards.ts";

export type AuthUser = { email: string; devAuth: boolean };

export type Authenticator = {
  // Registers auth routes (sign-in callbacks etc.) on the app.
  mount(app: FastifyInstance): void;
  authenticate(req: FastifyRequest): Promise<AuthUser | null>;
};

// OVERWATCH_DEV_AUTH=1: every request is the dev user. Env parsing refuses this in production.
export const devAuthenticator: Authenticator = {
  mount() {},
  authenticate: async () => ({ email: "dev@localhost", devAuth: true }),
};

const SignInResponse = z.object({ url: z.string().url() });

export function createAuthenticator(env: Env, db: Db): Authenticator {
  const oidc = env.oidc;
  if (!oidc) throw new Error("OIDC configuration missing");
  const owner = oidc.ownerEmail;
  const auth = betterAuth({
    baseURL: env.publicUrl,
    secret: oidc.secret,
    // Behind Caddy (TRUST_PROXY=1) the client address is in X-Forwarded-For; without it Better Auth's rate
    // limiter falls back to one shared bucket for everyone.
    advanced: { ipAddress: { ipAddressHeaders: env.trustProxy ? ["x-forwarded-for"] : [] } },
    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
      },
    }),
    plugins: [
      genericOAuth({
        config: [
          {
            providerId: "authentik",
            clientId: oidc.clientId,
            clientSecret: oidc.clientSecret,
            discoveryUrl: `${oidc.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
            scopes: ["openid", "profile", "email"],
            pkce: true,
          },
        ],
      }),
    ],
    databaseHooks: {
      // Single-owner app: nobody but OWNER_EMAIL may ever get a user row.
      user: { create: { before: async (u) => (u.email.toLowerCase() === owner ? { data: u } : false) } },
    },
  });

  return {
    mount(app) {
      // Better Auth wants the raw body; keep it as a Buffer inside this encapsulated scope.
      void app.register(async (scope) => {
        scope.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
        scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
        const bridge = async (req: FastifyRequest, reply: FastifyReply) => {
          const url = new URL(req.url, env.publicUrl);
          const body =
            req.method !== "GET" && req.method !== "HEAD" && Buffer.isBuffer(req.body)
              ? new Uint8Array(req.body)
              : undefined;
          const res = await auth.handler(
            new Request(url, { method: req.method, headers: fromNodeHeaders(req.headers), ...(body ? { body } : {}) }),
          );
          reply.status(res.status);
          res.headers.forEach((v, k) => {
            if (k !== "set-cookie") void reply.header(k, v);
          });
          const cookies = res.headers.getSetCookie();
          if (cookies.length > 0) void reply.header("set-cookie", cookies);
          return reply.send(Buffer.from(await res.arrayBuffer()));
        };
        scope.all("/api/auth/*", PUBLIC, bridge);
        // Browser entry point: start the Authentik flow and land on the app afterwards.
        scope.get("/api/login", PUBLIC, async (req, reply) => {
          const res = await auth.api.signInSocial({
            body: { provider: "authentik", callbackURL: "/" },
            headers: fromNodeHeaders(req.headers),
            asResponse: true,
          });
          const cookies = res.headers.getSetCookie();
          if (cookies.length > 0) void reply.header("set-cookie", cookies);
          const { url } = SignInResponse.parse(await res.json());
          return reply.redirect(url);
        });
      });
    },
    async authenticate(req) {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      const email = session?.user.email.toLowerCase();
      return email === owner ? { email, devAuth: false } : null;
    },
  };
}
