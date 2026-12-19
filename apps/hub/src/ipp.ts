// Minimal IPP client (RFC 8010/8011): just enough to read Get-Printer-Attributes. No dependencies.
import type { FetchLike } from "./http.ts";

export type IppRange = { low: number; high: number };
export type IppResolution = { x: number; y: number; unit: number };
export type IppCollection = Map<string, IppValue[]>;
export type IppValue = string | number | boolean | IppRange | IppResolution | IppCollection;
export type IppGroup = { tag: number; attrs: Map<string, IppValue[]> };
export type IppResponse = { version: [number, number]; status: number; requestId: number; groups: IppGroup[] };

const TAG = {
  operation: 0x01,
  end: 0x03,
  printer: 0x04,
  integer: 0x21,
  boolean: 0x22,
  enum: 0x23,
  octetString: 0x30,
  dateTime: 0x31,
  resolution: 0x32,
  range: 0x33,
  begCollection: 0x34,
  endCollection: 0x37,
  memberAttrName: 0x4a,
  keyword: 0x44,
  uri: 0x45,
  charset: 0x47,
  naturalLanguage: 0x48,
} as const;
const OP_GET_PRINTER_ATTRIBUTES = 0x000b;

export class IppError extends Error {}

// A Get-Printer-Attributes answer with every attribute is ~15 KB; refuse anything absurd.
export const MAX_IPP_BYTES = 256 * 1024;
const MAX_DEPTH = 8;

const utf8 = new TextEncoder();
const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

function attr(tag: number, name: string, value: string): number[] {
  const n = utf8.encode(name);
  const v = utf8.encode(value);
  return [tag, ...u16(n.length), ...n, ...u16(v.length), ...v];
}

// IPP/1.1 Get-Printer-Attributes with an explicit `requested-attributes` list.
export function encodeGetPrinterAttributes(requestId: number, printerUri: string, requested: string[]): Uint8Array {
  const out: number[] = [0x01, 0x01, ...u16(OP_GET_PRINTER_ATTRIBUTES), ...u32(requestId), TAG.operation];
  out.push(...attr(TAG.charset, "attributes-charset", "utf-8"));
  out.push(...attr(TAG.naturalLanguage, "attributes-natural-language", "en"));
  out.push(...attr(TAG.uri, "printer-uri", printerUri));
  requested.forEach((r, i) => out.push(...attr(TAG.keyword, i === 0 ? "requested-attributes" : "", r)));
  out.push(TAG.end);
  return Uint8Array.from(out);
}

class Reader {
  pos = 0;
  readonly view: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  need(n: number): void {
    if (this.pos + n > this.bytes.length) throw new IppError("truncated IPP message");
  }
  u8(): number {
    this.need(1);
    return this.view.getUint8(this.pos++);
  }
  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.pos);
    this.pos += 2;
    return v;
  }
  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.pos);
    this.pos += 4;
    return v;
  }
  take(n: number): Uint8Array {
    this.need(n);
    const v = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

function scalar(tag: number, b: Uint8Array): IppValue {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  switch (tag) {
    case TAG.integer:
    case TAG.enum:
      if (b.length !== 4) throw new IppError("bad integer length");
      return v.getInt32(0);
    case TAG.boolean:
      return b[0] === 1;
    case TAG.range:
      if (b.length !== 8) throw new IppError("bad range length");
      return { low: v.getInt32(0), high: v.getInt32(4) };
    case TAG.resolution:
      if (b.length !== 9) throw new IppError("bad resolution length");
      return { x: v.getInt32(0), y: v.getInt32(4), unit: v.getInt8(8) };
    case TAG.dateTime: {
      if (b.length !== 11) throw new IppError("bad dateTime length");
      const ms = Date.UTC(v.getUint16(0), b[2]! - 1, b[3]!, b[4]!, b[5]!, b[6]!, b[7]! * 100);
      const offset = (b[9]! * 60 + b[10]!) * 60_000 * (String.fromCharCode(b[8]!) === "-" ? -1 : 1);
      return new Date(ms - offset).toISOString();
    }
    default:
      return text(b); // text, name, keyword, uri, mimeMediaType, charset, naturalLanguage, octetString
  }
}

// Reads the values of one attribute whose first value tag was already read; handles nested collections.
function readValue(r: Reader, tag: number, depth = 0): IppValue {
  if (depth > MAX_DEPTH) throw new IppError("IPP collections nested too deeply");
  if (tag !== TAG.begCollection) {
    return scalar(tag, r.take(r.u16()));
  }
  r.take(r.u16()); // begCollection carries an empty value
  const members: IppCollection = new Map();
  let member = "";
  for (;;) {
    const t = r.u8();
    if (t === TAG.endCollection) {
      r.u16(); // name length (0)
      r.take(r.u16());
      return members;
    }
    r.take(r.u16()); // name length is 0 inside collections
    if (t === TAG.memberAttrName) {
      member = text(r.take(r.u16()));
      continue;
    }
    const value = readValue(r, t, depth + 1);
    members.set(member, [...(members.get(member) ?? []), value]);
  }
}

export function decodeResponse(bytes: Uint8Array): IppResponse {
  const r = new Reader(bytes);
  const version: [number, number] = [r.u8(), r.u8()];
  const status = r.u16();
  const requestId = r.i32();
  const groups: IppGroup[] = [];
  let group: IppGroup | null = null;
  let last = "";
  for (;;) {
    const tag = r.u8();
    if (tag === TAG.end) break;
    if (tag < 0x10) {
      group = { tag, attrs: new Map() };
      groups.push(group);
      continue;
    }
    if (!group) throw new IppError("attribute outside a group");
    const nameLen = r.u16();
    const name = nameLen === 0 ? last : text(r.take(nameLen));
    const value = readValue(r, tag);
    last = name;
    group.attrs.set(name, [...(group.attrs.get(name) ?? []), value]);
  }
  return { version, status, requestId, groups };
}

export const printerAttributes = (res: IppResponse): Map<string, IppValue[]> =>
  res.groups.find((g) => g.tag === TAG.printer)?.attrs ?? new Map();

// POST to the printer's IPP endpoint; any failure (printer off, timeout, IPP error status) throws.
export async function getPrinterAttributes(
  fetch: FetchLike,
  host: string,
  requested: string[],
  port = 631,
): Promise<Map<string, IppValue[]>> {
  const uri = `ipp://${host}:${port}/ipp/print`;
  const res = await fetch(`http://${host}:${port}/ipp/print`, {
    method: "POST",
    headers: { "content-type": "application/ipp" },
    body: encodeGetPrinterAttributes(1, uri, requested),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new IppError(`printer answered HTTP ${res.status}`);
  if (Number(res.headers?.get("content-length") ?? 0) > MAX_IPP_BYTES) throw new IppError("IPP response too large");
  // shortcut: without a content-length the body is read before the size check, bounded only by the 5 s timeout;
  // stream with a byte counter if a printer ever sends chunked responses.
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_IPP_BYTES) throw new IppError("IPP response too large");
  const decoded = decodeResponse(new Uint8Array(buf));
  // 0x0000-0x00ff are successful-ok variants (e.g. ignored-or-substituted-attributes = 0x0001).
  if (decoded.status > 0xff) throw new IppError(`IPP error 0x${decoded.status.toString(16)}`);
  return printerAttributes(decoded);
}
