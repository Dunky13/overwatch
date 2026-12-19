import { z } from "zod";
import { ApiErrorX as ApiErrorBody } from "./schemas.ts";

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly issues: { path: string; message: string }[] = [],
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "ApiFailure";
  }
}

// Every response is parsed with its protocol schema; a mismatch surfaces as status 0 "contract" failure.
export async function api<S extends z.ZodType>(
  path: string,
  schema: S,
  init: {
    method?: "GET" | "POST" | "PATCH" | "DELETE";
    body?: unknown;
    // A raw body (File, Blob, ...) is sent as is; the caller sets its content-type in `headers`.
    raw?: BodyInit;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
): Promise<z.output<S>> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? "GET",
      headers: {
        accept: "application/json",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...init.headers,
      },
      body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
      credentials: "same-origin",
      signal: init.signal,
    });
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new ApiFailure(0, "Cannot reach the hub. Check the network or that the hub is running.");
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    if (res.ok) throw new ApiFailure(0, `${path} did not return JSON`);
  }
  if (!res.ok) {
    const body = ApiErrorBody.safeParse(json);
    if (body.success)
      throw new ApiFailure(res.status, body.data.message, body.data.issues ?? [], body.data.code ?? null);
    throw new ApiFailure(res.status, `${res.status} ${res.statusText || "request failed"}`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((i) => ({ path: i.path.join("."), message: i.message }));
    throw new ApiFailure(0, `Unexpected response from ${path}: the hub and web disagree on the contract.`, issues);
  }
  return parsed.data;
}

// Hub errors carry a message, an optional machine code and field issues; show all three so a refused plan says why.
export function errorMessage(e: unknown): string {
  if (e instanceof ApiFailure) {
    const issues = e.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ");
    return `${e.message}${issues ? ` (${issues})` : ""}${e.code ? ` [${e.code}]` : ""}`;
  }
  return e instanceof Error ? e.message : "Something went wrong";
}
