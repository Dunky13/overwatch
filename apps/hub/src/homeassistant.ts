import { z } from "zod";
import { createHttpClient, type FetchLike, type HttpClient } from "./http.ts";

export type Notification = {
  title: string;
  message: string;
  // Absolute URL opened when the notification is tapped.
  url: string;
  // Same tag replaces the earlier notification on the phone instead of stacking.
  tag: string;
};

/** Home Assistant REST client; only what phone alerts need. */
export function createHomeAssistant(opts: { url: string; token: string; fetch: FetchLike }) {
  const client: HttpClient = createHttpClient({
    baseUrl: `${opts.url.replace(/\/+$/, "")}/api`,
    headers: () => ({ authorization: `Bearer ${opts.token}` }),
    fetch: opts.fetch,
  });
  return {
    /** Calls notify.<service>. HA answers with the states the call changed (usually an empty list). */
    async notify(service: string, n: Notification): Promise<void> {
      await client.request(
        {
          method: "POST",
          path: `/services/notify/${encodeURIComponent(service)}`,
          body: {
            title: n.title,
            message: n.message,
            // clickAction: Android companion app; url: iOS.
            data: { clickAction: n.url, url: n.url, tag: n.tag, group: "overwatch" },
          },
        },
        z.array(z.looseObject({})).nullable(),
      );
    },
  };
}

export type HomeAssistant = ReturnType<typeof createHomeAssistant>;
