import { z } from "zod";
import { createHttpClient, type HttpClient } from "../../http.ts";
import { defineIntegration } from "../define.ts";
import type { Configured } from "../types.ts";

const Token = z.object({ access_token: z.string().min(1), expires_in: z.number().default(3600) });
export const TailscaleDevices = z.object({
  devices: z.array(
    z.looseObject({
      id: z.string(),
      name: z.string().default(""),
      hostname: z.string().default(""),
      os: z.string().default(""),
      addresses: z.array(z.string()).default([]),
      authorized: z.boolean().default(false),
      lastSeen: z.string().nullish(),
      keyExpiryDisabled: z.boolean().default(false),
      expires: z.string().nullish(),
      updateAvailable: z.boolean().default(false),
      tags: z.array(z.string()).default([]),
      connectedToControl: z.boolean().optional(),
    }),
  ),
});
export const TailscaleDevice = TailscaleDevices.shape.devices.element;

const validDate = (s: string | null | undefined): string | null => {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) || t < Date.parse("2000-01-01") ? null : new Date(t).toISOString(); // Go zero time = no expiry
};

type TsClient = { http: HttpClient; tailnet: string };

export const tailscale = defineIntegration({
  id: "tailscale",
  name: "Tailscale",
  pollIntervalSec: 120,
  configure({ env, fetch, now }): Configured<TsClient> {
    const c = env.tailscale;
    if (!c) {
      const missing = env.partial.tailscale;
      return {
        ok: false,
        reason: missing
          ? `missing ${missing.join(", ")}`
          : "TAILSCALE_TAILNET, TAILSCALE_OAUTH_CLIENT_ID, TAILSCALE_OAUTH_CLIENT_SECRET not set",
      };
    }
    const anon = createHttpClient({ baseUrl: c.apiUrl, headers: () => ({}), fetch });
    let cached: { token: string; expiresAt: number } | null = null;
    const bearer = async () => {
      if (!cached || cached.expiresAt - 60_000 < now().getTime()) {
        const t = await anon.request(
          {
            method: "POST",
            path: "/api/v2/oauth/token",
            contentType: "form",
            body: { grant_type: "client_credentials", client_id: c.clientId, client_secret: c.clientSecret },
          },
          Token,
        );
        cached = { token: t.access_token, expiresAt: now().getTime() + t.expires_in * 1000 };
      }
      return { authorization: `Bearer ${cached.token}` };
    };
    return {
      ok: true,
      client: { http: createHttpClient({ baseUrl: c.apiUrl, headers: bearer, fetch }), tailnet: c.tailnet },
    };
  },
  http: (client: TsClient) => client.http,
  async poll({ http, tailnet }, ctx) {
    const res = await http.get(`/api/v2/tailnet/${encodeURIComponent(tailnet)}/devices`, TailscaleDevices, {
      fields: "all",
    });
    const nowMs = ctx.now().getTime();
    return {
      devices: res.devices.map((d) => {
        const lastSeen = validDate(d.lastSeen);
        return {
          id: d.id,
          name: d.name,
          hostname: d.hostname,
          os: d.os,
          addresses: d.addresses,
          online: d.connectedToControl ?? (lastSeen !== null && nowMs - Date.parse(lastSeen) < 300_000),
          lastSeen,
          authorized: d.authorized,
          keyExpiry: validDate(d.expires),
          keyExpiryDisabled: d.keyExpiryDisabled,
          updateAvailable: d.updateAvailable,
          tags: d.tags,
        };
      }),
    };
  },
  metrics(d, ctx) {
    const ts = ctx.now().getTime();
    return [
      { series: "tailscale.devices.online", scope: "tailnet", ts, value: d.devices.filter((x) => x.online).length },
      { series: "tailscale.devices.total", scope: "tailnet", ts, value: d.devices.length },
    ];
  },
});
