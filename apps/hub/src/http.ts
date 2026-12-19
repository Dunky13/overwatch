import { readFileSync } from "node:fs";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";
import type { z } from "zod";
import { type Json, parseJson } from "./json.ts";

export type FetchInit = {
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
  dispatcher?: Dispatcher;
  signal?: AbortSignal;
  redirect?: "manual";
};
export type FetchResponse = {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  // Streamed body, when the transport offers one (lets callers cap what they read).
  body?: (AsyncIterable<Uint8Array> & { cancel?: () => Promise<unknown> }) | null;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
};
export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponse>;

export const defaultFetch: FetchLike = (url, init) => undiciFetch(url, init);

const formFields = (body: Json): Record<string, string> =>
  typeof body === "object" && body !== null && !Array.isArray(body)
    ? Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)]))
    : {};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export type RequestSpec = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string>;
  body?: Json;
  contentType?: "json" | "merge-patch" | "form";
};

export type HttpClient = {
  readonly baseUrl: string;
  // Absolute URL a request would hit (credentials are never part of it).
  urlFor(spec: Pick<RequestSpec, "path" | "query">): string;
  request<S extends z.ZodType>(spec: RequestSpec, schema: S): Promise<z.output<S>>;
  get<S extends z.ZodType>(path: string, schema: S, query?: Record<string, string>): Promise<z.output<S>>;
  // Plain-text GET (e.g. pod logs); the tail beyond `maxChars` is kept, the start dropped.
  getText(path: string, query: Record<string, string>, maxChars: number): Promise<string>;
};

export type ClientOptions = {
  baseUrl: string;
  headers: () => Promise<Record<string, string>> | Record<string, string>;
  caFile?: string | undefined;
  fetch?: FetchLike;
  timeoutMs?: number;
};

// TLS verification is never disabled: self-signed endpoints are trusted via an explicit CA file.
export function createHttpClient(opts: ClientOptions): HttpClient {
  const doFetch = opts.fetch ?? defaultFetch;
  const dispatcher = opts.caFile ? new Agent({ connect: { ca: readFileSync(opts.caFile) } }) : undefined;
  const base = opts.baseUrl.replace(/\/$/, "");

  const urlFor = (spec: Pick<RequestSpec, "path" | "query">): string => {
    const q = spec.query && Object.keys(spec.query).length > 0 ? `?${new URLSearchParams(spec.query).toString()}` : "";
    return `${base}${spec.path.startsWith("/") ? "" : "/"}${spec.path}${q}`;
  };

  async function request<S extends z.ZodType>(spec: RequestSpec, schema: S): Promise<z.output<S>> {
    const url = urlFor(spec);
    const headers: Record<string, string> = { accept: "application/json", ...(await opts.headers()) };
    let body: string | undefined;
    if (spec.body !== undefined) {
      if (spec.contentType === "form") {
        headers["content-type"] = "application/x-www-form-urlencoded";
        body = new URLSearchParams(formFields(spec.body)).toString();
      } else {
        headers["content-type"] =
          spec.contentType === "merge-patch" ? "application/merge-patch+json" : "application/json";
        body = JSON.stringify(spec.body);
      }
    }
    const init: FetchInit = { method: spec.method, headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) };
    if (body !== undefined) init.body = body;
    if (dispatcher) init.dispatcher = dispatcher;
    const res = await doFetch(url, init);
    const text = await res.text();
    if (!res.ok)
      throw new HttpError(res.status, `${spec.method} ${spec.path} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
    return text.trim() === "" ? schema.parse(null) : parseJson(text, schema);
  }

  async function getText(path: string, query: Record<string, string>, maxChars: number): Promise<string> {
    const init: FetchInit = {
      method: "GET",
      // Kubernetes log endpoints refuse `text/plain` with 406; kubectl sends */* as well.
      headers: { accept: "*/*", ...(await opts.headers()) },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    };
    if (dispatcher) init.dispatcher = dispatcher;
    const res = await doFetch(urlFor({ path, query }), init);
    const text = await res.text();
    if (!res.ok) throw new HttpError(res.status, `GET ${path} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
    return text.length > maxChars ? text.slice(-maxChars) : text;
  }

  return {
    baseUrl: base,
    urlFor,
    request,
    getText,
    get: (path, schema, query) => request(query ? { method: "GET", path, query } : { method: "GET", path }, schema),
  };
}

// Frees the connection of a response whose body is not wanted (undici keeps the socket until it is read or cancelled).
export async function discard(r: FetchResponse): Promise<void> {
  await r.body?.cancel?.().catch(() => undefined);
}

// Reads a response body without ever holding more than `limit` bytes: the declared length is checked first, then the
// stream is counted and cancelled as soon as it overruns. Transports without a stream fall back to one buffered read.
export async function readCappedBody(r: FetchResponse, limit: number, tooBig: () => Error): Promise<Buffer> {
  const declared = Number(r.headers?.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) {
    await discard(r);
    throw tooBig();
  }
  if (!r.body) {
    const all = Buffer.from(await r.arrayBuffer());
    if (all.length > limit) throw tooBig();
    return all;
  }
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of r.body) {
    n += chunk.length;
    if (n > limit) throw tooBig(); // leaving the loop cancels the stream
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
