import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseAllDocuments } from "yaml";
import { z } from "zod";
import type { PlanStep } from "@overwatch/protocol";
import { K8sObject } from "../integrations/k3s/index.ts";
import { toJson } from "../json.ts";
import { defineAction, notConfigured, PlanError, requireHttp, type ActionContext } from "./types.ts";

const dnsLabel = z.string().regex(/^[a-z]([a-z0-9-]{0,40}[a-z0-9])?$/);
const Input = z.object({
  template: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .default("web"),
  name: dnsLabel,
  // Overwatch launches go to their own namespace (least privilege; keeps them out of Flux-owned ones).
  namespace: dnsLabel.default("overwatch-apps"),
  image: z.string().regex(/^[a-z0-9][a-zA-Z0-9._/:@-]{0,254}$/),
  replicas: z.number().int().min(1).max(10).default(1),
  port: z.number().int().min(1).max(65535).default(8080),
  pool: z.enum(["floor", "burst"]).default("burst"),
});

const KIND_PATHS: Record<string, (ns: string) => string> = {
  Deployment: (ns) => `/apis/apps/v1/namespaces/${ns}/deployments`,
  Service: (ns) => `/api/v1/namespaces/${ns}/services`,
};

export function listTemplates(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => f.replace(/\.yaml$/, ""));
}

export function renderTemplate(text: string, vars: Record<string, string>) {
  const filled = text.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => {
    const v = vars[k];
    if (v === undefined) throw new PlanError(`template references unknown variable ${k}`);
    return v;
  });
  return parseAllDocuments(filled).flatMap((doc) => {
    if (doc.errors.length > 0) throw new PlanError(`template is not valid YAML: ${doc.errors[0]?.message}`);
    const parsed = K8sObject.safeParse(doc.toJS());
    if (!parsed.success) throw new PlanError("template produced an invalid Kubernetes object");
    return [{ kind: parsed.data.kind ?? "", json: toJson(parsed.data) }];
  });
}

async function plan(input: z.infer<typeof Input>, ctx: ActionContext) {
  const k8s = requireHttp(ctx, "k8s");
  if (!ctx.env.k8s) throw new PlanError("k8s not configured", 409);
  if (!listTemplates(ctx.k8sTemplatesDir).includes(input.template))
    throw new PlanError(`unknown template ${input.template}`, 404);
  if (!/^[A-Za-z0-9]([A-Za-z0-9._/-]{0,251}[A-Za-z0-9])?$/.test(ctx.env.k8s.poolLabel))
    throw new PlanError("K8S_POOL_LABEL is not a valid label key", 409);
  const text = readFileSync(join(ctx.k8sTemplatesDir, `${input.template}.yaml`), "utf8");
  const objects = renderTemplate(text, {
    name: input.name,
    namespace: input.namespace,
    image: input.image,
    replicas: String(input.replicas),
    port: String(input.port),
    pool: input.pool,
    poolLabel: ctx.env.k8s.poolLabel,
  });
  const steps: PlanStep[] = [];
  for (const o of objects) {
    const path = KIND_PATHS[o.kind]?.(input.namespace);
    if (!path) throw new PlanError(`template kind ${o.kind} is not allowed`);
    const request = {
      kind: "http" as const,
      target: "k8s" as const,
      method: "POST" as const,
      path,
      body: o.json,
      contentType: "json" as const,
    };
    // Plan = the API server's own dry run (nothing is persisted).
    let preview;
    try {
      preview = await k8s.request(
        { method: "POST", path, query: { dryRun: "All", fieldManager: "overwatch" }, body: o.json },
        K8sObject,
      );
    } catch (e) {
      throw new PlanError(
        `server-side dry run of ${o.kind} ${input.name} failed: ${e instanceof Error ? e.message : String(e)}`,
        409,
      );
    }
    steps.push({
      id: `create-${o.kind.toLowerCase()}`,
      description: `Create ${o.kind} ${input.namespace}/${input.name} on the ${input.pool} pool`,
      request: { ...request, query: { fieldManager: "overwatch" } },
      preview: toJson(preview),
    });
  }
  return {
    title: `Deploy ${input.image} as ${input.namespace}/${input.name} (${input.replicas}x, ${input.pool})`,
    confirm: input.name,
    steps,
    reclaim: null,
    warnings:
      input.pool === "burst"
        ? []
        : ["floor-pinned workloads compete with cluster-critical services for the floor nodes."],
  };
}

export const k8sSpinUp = defineAction({
  id: "k8s.spin-up",
  name: "Spin up a workload on the cluster",
  description: "Deploy from a catalog template (Deployment + Service); plan is the server-side dry run.",
  integration: "k3s",
  input: Input,
  unavailable: (ctx) => notConfigured(ctx, "k8s"),
  plan,
});
