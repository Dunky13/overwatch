import { z } from "zod";
import type { PlanStep } from "@overwatch/protocol";
import { TailscaleDevice } from "../integrations/tailscale/index.ts";
import { defineAction, notConfigured, requireHttp } from "./types.ts";

const deviceId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const Input = z.discriminatedUnion("op", [
  z.object({ op: z.literal("authorize"), deviceId }),
  z.object({ op: z.literal("set-tags"), deviceId, tags: z.array(z.string().regex(/^tag:[a-z0-9-]+$/)).max(20) }),
  z.object({ op: z.literal("disable-key-expiry"), deviceId }),
  z.object({ op: z.literal("remove"), deviceId }),
]);

export const tailscaleDevice = defineAction({
  id: "tailscale.device",
  name: "Tailscale device",
  description: "Authorise a device, set its tags, disable key expiry, or remove it from the tailnet.",
  integration: "tailscale",
  input: Input,
  unavailable: (ctx) => notConfigured(ctx, "tailscale"),
  async plan(input, ctx) {
    const device = await requireHttp(ctx, "tailscale").get(`/api/v2/device/${input.deviceId}`, TailscaleDevice);
    const label = device.hostname || device.name || device.id;
    const p = `/api/v2/device/${input.deviceId}`;
    const http = (
      method: "POST" | "DELETE",
      path: string,
      body?: { [k: string]: boolean | string[] },
    ): PlanStep["request"] => ({
      kind: "http",
      target: "tailscale",
      method,
      path,
      query: {},
      contentType: "json",
      ...(body ? { body } : {}),
    });
    const [description, request, warnings]: [string, PlanStep["request"], string[]] =
      input.op === "authorize"
        ? [`Authorise ${label}`, http("POST", `${p}/authorized`, { authorized: true }), []]
        : input.op === "set-tags"
          ? [
              `Set tags of ${label} to ${input.tags.join(", ") || "(none)"}`,
              http("POST", `${p}/tags`, { tags: input.tags }),
              ["Changing tags replaces all existing tags and can change ACL access."],
            ]
          : input.op === "disable-key-expiry"
            ? [`Disable key expiry for ${label}`, http("POST", `${p}/key`, { keyExpiryDisabled: true }), []]
            : [
                `Remove ${label} from the tailnet`,
                http("DELETE", p),
                ["The device is deleted and must re-authenticate to rejoin."],
              ];
    return {
      title: description,
      confirm: label,
      steps: [{ id: input.op, description, request }],
      reclaim: null,
      warnings,
    };
  },
});
