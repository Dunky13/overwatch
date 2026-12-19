import { execFile } from "node:child_process";
import net from "node:net";
import type { z } from "zod";
import type { PrintJob, PrintOption, PrintQueueState, PrintSettings, PrintStatus } from "@overwatch/protocol";

// Thin CUPS client. Every external call goes through an injectable runner so tests never run real `lp`.
export type RunResult = { stdout: string; stderr: string; code: number };
export type Runner = (cmd: string, args: string[]) => Promise<RunResult>;
export type Probe = (host: string, port: number) => Promise<boolean>;

// `status` is the HTTP status the central error handler answers with.
export class PrintError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 502 | 503 = 502,
  ) {
    super(message);
  }
}

export type QueueState = z.infer<typeof PrintQueueState>;
export type QueueJob = z.infer<typeof PrintJob>;
export type PrintSnapshot = Omit<Extract<z.infer<typeof PrintStatus>, { configured: true }>, "configured" | "queue">;
export type QueueOption = z.infer<typeof PrintOption>;
// Validated job settings plus PPD choices ({ PageSize: "A4" }) already checked against the queue's options.
export type PrintOptions = z.infer<typeof PrintSettings> & { ppd: Record<string, string> };

const TIMEOUT_MS = 10_000;

export const execRunner: Runner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024, env: { ...process.env, LANG: "C", LC_ALL: "C" } },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ stdout, stderr: err && !stderr ? err.message : stderr, code });
      },
    );
  });

export const tcpProbe: Probe = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 2000 });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });

// `lpstat -l -p <queue>`: first line carries the state, the `Alerts:` line the printer-state-reasons.
export function parseQueueState(out: string): { state: QueueState; reasons: string[] } {
  const lines = out.split("\n");
  const head = /^printer \S+ (is idle|now printing|disabled|is stopped)/.exec(lines[0] ?? "")?.[1];
  if (!head) throw new PrintError(`Unrecognised lpstat output: ${(lines[0] ?? "").slice(0, 120)}`);
  const state: QueueState = head === "is idle" ? "idle" : head === "now printing" ? "printing" : "stopped";
  const reasons = (/^\s*Alerts:\s*(.*)$/m.exec(out)?.[1] ?? "").split(/\s+/).filter((r) => r && r !== "none");
  // A disabled queue lists its reason on the following line ("disabled since ... -\n\tPaused").
  if (head === "disabled" && lines[0]?.endsWith(" -") && lines[1]?.trim()) reasons.unshift(lines[1].trim());
  return { state, reasons };
}

// `lpstat -v <queue>`: "device for hp: ipp://host/ipp/print" -> host and port (631 for ipp/ipps).
export function parseDevice(out: string): { host: string; port: number } | null {
  const uri = /^device for \S+: (\S+)/m.exec(out)?.[1];
  if (!uri) return null;
  try {
    const u = new URL(uri);
    const port = u.port ? Number(u.port) : u.protocol === "ipp:" || u.protocol === "ipps:" ? 631 : null;
    const host = u.hostname.replace(/^\[|\]$/g, "");
    return host && port ? { host, port } : null;
  } catch {
    return null;
  }
}

// `lpq -P <queue>` (Debian package cups-bsd): table of "active  owner  12  file name  1234 bytes".
export function parseQueue(out: string): Omit<QueueJob, "status" | "failed">[] {
  const jobs: Omit<QueueJob, "status" | "failed">[] = [];
  for (const line of out.split("\n")) {
    const m = /^(active|\d+(?:st|nd|rd|th))\s+(\S+)\s+(\d+)\s+(.+?)\s+(\d+) bytes\s*$/.exec(line);
    if (m)
      jobs.push({ rank: m[1] ?? "", owner: m[2] ?? "", id: Number(m[3]), title: m[4] ?? "", sizeBytes: Number(m[5]) });
  }
  return jobs;
}

// `lpstat -l -o <queue>`: per job a "<queue>-<id> owner size date" line, then indented `Status:` / `Alerts:` lines.
// A file CUPS cannot convert stays queued with `job-completed-with-errors`; surface it instead of "waiting".
export function parseJobDetails(out: string): Map<number, { status: string | null; failed: boolean }> {
  const jobs = new Map<number, { status: string | null; failed: boolean }>();
  let current: { status: string | null; failed: boolean } | null = null;
  for (const line of out.split("\n")) {
    const head = /^\S+-(\d+)\s/.exec(line);
    if (head?.[1]) {
      current = { status: null, failed: false };
      jobs.set(Number(head[1]), current);
    } else if (current) {
      const status = /^\s+Status:\s*(.+)$/.exec(line)?.[1];
      if (status) current.status = status.trim();
      if (/^\s+Alerts:.*\b(job-completed-with-errors|document-format-error|document-unprintable-error)\b/.test(line))
        current.failed = true;
    }
  }
  return jobs;
}

// `lpoptions -p <queue> -l`: "PageSize/Media Size: 4x6 *A4 A5 Custom.WIDTHxHEIGHT"; `*` marks the default.
export function parseOptions(out: string): QueueOption[] {
  const options: QueueOption[] = [];
  for (const line of out.split("\n")) {
    const m = /^([A-Za-z0-9_.-]+)\/([^:]*): (.*)$/.exec(line);
    if (!m?.[1]) continue;
    const tokens = (m[3] ?? "").split(/\s+/).filter((t) => t && t !== "Custom.WIDTHxHEIGHT");
    options.push({
      key: m[1],
      label: m[2] ?? m[1],
      choices: tokens.map((t) => t.replace(/^\*/, "")),
      default: tokens.find((t) => t.startsWith("*"))?.slice(1) ?? null,
    });
  }
  return options;
}

export function parseRequestId(out: string): number | null {
  const m = /request id is \S+-(\d+) /.exec(out);
  return m?.[1] ? Number(m[1]) : null;
}

const OPTIONS_TTL_MS = 10 * 60_000;

export function createPrintClient(run: Runner = execRunner, probe: Probe = tcpProbe, now: () => number = Date.now) {
  const cache = new Map<string, { at: number; options: QueueOption[] }>();
  const must = async (cmd: string, args: string[]): Promise<string> => {
    const r = await run(cmd, args);
    if (r.code !== 0) throw new PrintError(`${cmd} failed: ${(r.stderr || r.stdout).trim().slice(0, 200) || r.code}`);
    return r.stdout;
  };
  return {
    async status(queue: string): Promise<PrintSnapshot> {
      const [stateOut, deviceOut, queueOut, detailOut] = await Promise.all([
        must("lpstat", ["-l", "-p", queue]),
        must("lpstat", ["-v", queue]),
        must("lpq", ["-P", queue]),
        must("lpstat", ["-l", "-o", queue]),
      ]);
      const device = parseDevice(deviceOut);
      const details = parseJobDetails(detailOut);
      return {
        ...parseQueueState(stateOut),
        printerOn: device ? await probe(device.host, device.port) : null,
        jobs: parseQueue(queueOut).map((j) => ({ ...j, ...(details.get(j.id) ?? { status: null, failed: false }) })),
      };
    },
    async options(queue: string): Promise<QueueOption[]> {
      const hit = cache.get(queue);
      if (hit && now() - hit.at < OPTIONS_TTL_MS) return hit.options;
      const options = parseOptions(await must("lpoptions", ["-p", queue, "-l"]));
      cache.set(queue, { at: now(), options });
      return options;
    },
    async submit(queue: string, file: string, title: string, o: PrintOptions): Promise<number> {
      const opts = [
        ...(o.orientation === "auto" ? [] : ["-o", `orientation-requested=${o.orientation === "portrait" ? 3 : 4}`]),
        ...(o.color === "auto" ? [] : ["-o", `print-color-mode=${o.color}`]),
        "-o",
        `sides=${o.sides}`,
        ...(o.pageRanges ? ["-o", `page-ranges=${o.pageRanges}`] : []),
        ...(o.numberUp === 1 ? [] : ["-o", `number-up=${o.numberUp}`]),
        ...(o.pageSet === "all" ? [] : ["-o", `page-set=${o.pageSet}`]),
        ...(o.outputOrder === "normal" ? [] : ["-o", "outputorder=reverse"]),
        ...(o.printScaling === "auto" ? [] : ["-o", `print-scaling=${o.printScaling}`]),
        ...Object.entries(o.ppd).flatMap(([k, v]) => ["-o", `${k}=${v}`]),
      ];
      const out = await must("lp", ["-d", queue, "-n", String(o.copies), "-t", title, ...opts, "--", file]);
      const id = parseRequestId(out);
      if (id === null) throw new PrintError(`Unexpected lp output: ${out.trim().slice(0, 120)}`);
      return id;
    },
    async cancel(queue: string, id: number): Promise<void> {
      const r = await run("cancel", [`${queue}-${id}`]);
      if (r.code === 0) return;
      // CUPS 2.4: "cancel: cancel-job failed: Job #999 does not exist." / "... is already completed - can't cancel."
      const msg = (r.stderr || r.stdout).trim().slice(0, 200);
      throw new PrintError(
        msg || `cancel failed (${r.code})`,
        /does not exist/.test(msg) ? 404 : /already (completed|canceled|aborted)/.test(msg) ? 409 : 502,
      );
    },
  };
}
export type PrintClient = ReturnType<typeof createPrintClient>;
