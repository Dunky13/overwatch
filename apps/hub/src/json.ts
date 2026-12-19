import { z } from "zod";

// The single place where untrusted text becomes a value: always through a Zod schema.
export function parseJson<S extends z.ZodType>(text: string, schema: S): z.output<S> {
  return schema.parse(JSON.parse(text));
}

export const Json = z.json();
export type Json = z.infer<typeof Json>;

// Normalises any JSON-serialisable value (drops undefined) into a validated Json value.
export const toJson = (v: object): Json => Json.parse(JSON.parse(JSON.stringify(v)));
