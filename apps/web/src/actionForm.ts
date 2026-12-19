import { z } from "zod";

// The subset of JSON Schema the hub's action inputs use. Anything else falls back to a raw JSON editor.
const Prop = z.object({
  type: z.enum(["string", "integer", "number", "boolean", "array"]).optional(),
  enum: z.array(z.string()).optional(),
  const: z.string().optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  pattern: z.string().optional(),
  description: z.string().optional(),
  items: z.object({ pattern: z.string().optional() }).optional(),
});
const ObjectSchema = z.object({
  properties: z.record(z.string(), Prop).default({}),
  required: z.array(z.string()).default([]),
});
const FormSchema = z.union([
  z.object({ oneOf: z.array(ObjectSchema).min(1) }).transform((s) => s.oneOf),
  ObjectSchema.transform((s) => [s]),
]);

export type Prop = z.infer<typeof Prop>;
export type Variant = z.infer<typeof ObjectSchema>;

export const parseFormSchema = (schema: unknown): Variant[] | null => {
  const r = FormSchema.safeParse(schema);
  return r.success ? r.data : null;
};

// The const-valued property (e.g. op) names a variant.
export const variantKey = (v: Variant): string => {
  for (const [k, p] of Object.entries(v.properties)) if (p.const !== undefined) return `${k}=${p.const}`;
  return "";
};
export const variantLabel = (v: Variant): string => variantKey(v).split("=")[1] ?? "default";

export type Built = { input: Record<string, string | number | boolean | string[]>; errors: Record<string, string> };

export function buildInput(v: Variant, values: Record<string, string>): Built {
  const input: Built["input"] = {};
  const errors: Built["errors"] = {};
  for (const [name, p] of Object.entries(v.properties)) {
    if (p.const !== undefined) {
      input[name] = p.const;
      continue;
    }
    const raw = (values[name] ?? "").trim();
    if (p.type === "boolean") {
      input[name] = raw === "true";
      continue;
    }
    if (raw === "") {
      if (v.required.includes(name) && p.type !== "array") errors[name] = "Required";
      else if (p.type === "array" && v.required.includes(name)) input[name] = [];
      continue;
    }
    if (p.type === "integer" || p.type === "number") {
      const n = Number(raw);
      if (!Number.isFinite(n) || (p.type === "integer" && !Number.isInteger(n))) errors[name] = "Enter a whole number";
      else if (p.minimum !== undefined && n < p.minimum) errors[name] = `At least ${p.minimum}`;
      else if (p.maximum !== undefined && n > p.maximum) errors[name] = `At most ${p.maximum}`;
      else input[name] = n;
    } else if (p.type === "array") {
      const items = raw
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      const bad = p.items?.pattern ? items.find((i) => !new RegExp(p.items?.pattern ?? "").test(i)) : undefined;
      if (bad) errors[name] = `"${bad}" is not valid (expected ${p.items?.pattern})`;
      else input[name] = items;
    } else if (p.pattern && !new RegExp(p.pattern).test(raw)) {
      errors[name] = `Does not match ${p.pattern}`;
    } else {
      input[name] = raw;
    }
  }
  return { input, errors };
}

// Exact text the user must type: compared verbatim, no trimming.
export const confirmationMatches = (typed: string, expected: string): boolean =>
  expected.length > 0 && typed === expected;
