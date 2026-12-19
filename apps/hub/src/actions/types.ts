import { z } from "zod";
import type { PlanStep, ReclaimInfo } from "@overwatch/protocol";
import type { Db } from "../db/client.ts";
import type { Env } from "../env.ts";
import type { FetchLike, HttpClient } from "../http.ts";
import { Json } from "../json.ts";
import type { IntegrationId } from "../integrations/types.ts";
import type { Catalog } from "./catalog.ts";

export class PlanError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 422 | 502 = 422,
  ) {
    super(message);
    this.name = "PlanError";
  }
}

export type HttpTarget = "proxmox" | "opnsense" | "tailscale" | "k8s" | "gitops";

export type ActionContext = {
  env: Env;
  db: Db;
  fetch: FetchLike;
  now: () => Date;
  // Client of a configured integration, or null.
  http(target: HttpTarget): HttpClient | null;
  sleep(ms: number): Promise<void>;
  // Resolves a hostname to its addresses (empty when it does not resolve).
  lookup(host: string): Promise<string[]>;
  catalog: Catalog | null;
  k8sTemplatesDir: string;
};

export type PlanDraft = {
  title: string;
  confirm: string;
  steps: PlanStep[];
  reclaim: z.infer<typeof ReclaimInfo> | null;
  warnings: string[];
};

export type ActionDef<I> = {
  id: string;
  name: string;
  description: string;
  integration: IntegrationId;
  input: z.ZodType<I>;
  // Reason the action cannot be planned right now (e.g. integration not configured), else null.
  unavailable(ctx: ActionContext): string | null;
  plan(input: I, ctx: ActionContext): Promise<PlanDraft>;
};

export type Action = {
  id: string;
  name: string;
  description: string;
  integration: IntegrationId;
  inputSchema: Json;
  unavailable(ctx: ActionContext): string | null;
  plan(rawInput: Json, ctx: ActionContext): Promise<{ draft: PlanDraft; input: Json }>;
};

export function defineAction<I>(def: ActionDef<I>): Action {
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    integration: def.integration,
    inputSchema: Json.parse(z.toJSONSchema(def.input, { io: "input" })),
    unavailable: def.unavailable,
    async plan(rawInput, ctx) {
      const parsed = def.input.safeParse(rawInput);
      if (!parsed.success) throw new PlanError(`Invalid input: ${z.prettifyError(parsed.error)}`);
      const reason = def.unavailable(ctx);
      if (reason) throw new PlanError(reason, 409);
      return { draft: await def.plan(parsed.data, ctx), input: rawInput };
    },
  };
}

export const requireHttp = (ctx: ActionContext, target: HttpTarget): HttpClient => {
  const c = ctx.http(target);
  if (!c) throw new PlanError(`${target} integration is not configured`, 409);
  return c;
};
export const notConfigured = (ctx: ActionContext, ...targets: HttpTarget[]): string | null => {
  const missing = targets.filter((t) => !ctx.http(t));
  return missing.length > 0 ? `Not configured: ${missing.join(", ")}` : null;
};
