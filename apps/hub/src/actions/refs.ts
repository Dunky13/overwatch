import type { Json } from "../json.ts";

const REF = /^\$ref:([a-z0-9-]+)\.([A-Za-z_][A-Za-z0-9_]*)$/;

// Replaces "$ref:<stepId>.<field>" strings with a field of an earlier step's response.
export function resolveRefs(value: Json | undefined, responses: ReadonlyMap<string, Json>): Json | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    const m = REF.exec(value);
    if (!m || m[1] === undefined || m[2] === undefined) return value;
    const resp = responses.get(m[1]);
    const field = resp && typeof resp === "object" && !Array.isArray(resp) ? resp[m[2]] : undefined;
    if (field === undefined) throw new Error(`unresolved reference ${value}: step ${m[1]} has no field ${m[2]}`);
    return field;
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, responses) ?? null);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, responses) ?? null]));
  }
  return value;
}
