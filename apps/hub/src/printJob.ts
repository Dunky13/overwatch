import { audit } from "./actions/engine.ts";
import type { Db } from "./db/client.ts";
import type { Json } from "./json.ts";
import type { PrintClient, PrintOptions } from "./print.ts";

// Submit one file to the CUPS queue and write the audit row. Shared by the Print upload and "Print copy" on a scan.
export async function submitPrint(p: {
  db: Db;
  now: () => Date;
  client: PrintClient;
  queue: string;
  actor: string;
  file: string;
  title: string;
  settings: PrintOptions;
  payload: Record<string, Json>; // extra audit fields (bytes, scan id, ...)
}): Promise<number> {
  const jobId = await p.client.submit(p.queue, p.file, p.title, p.settings);
  audit(p.db, {
    at: p.now(),
    actor: p.actor,
    kind: "print",
    summary: `Queued "${p.title}" x${p.settings.copies} on ${p.queue}`,
    payload: { title: p.title, ...p.payload, jobId, settings: p.settings },
  });
  return jobId;
}
