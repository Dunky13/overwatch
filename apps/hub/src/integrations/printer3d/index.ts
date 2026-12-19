import { z } from "zod";
import type { IntegrationSnapshot, Printer3dSnapshot } from "@overwatch/protocol";
import { createHttpClient } from "../../http.ts";
import { defineIntegration } from "../define.ts";

type Snapshot = z.infer<typeof Printer3dSnapshot>;
const n = z.number().nullable().optional();

// PrusaLink v1 (Buddy firmware: MK4, XL, Core One, MINI). Only the fields used here; the rest passes.
export const PrusaStatus = z.looseObject({
  job: z
    .looseObject({ id: z.number().int(), progress: z.number().optional(), time_remaining: n, time_printing: n })
    .optional(),
  printer: z.looseObject({
    state: z.string(),
    temp_nozzle: n,
    target_nozzle: n,
    temp_bed: n,
    target_bed: n,
  }),
});
export const PrusaJob = z.looseObject({
  id: z.number().int(),
  state: z.string().optional(),
  progress: z.number().optional(),
  time_remaining: n,
  time_printing: n,
  file: z
    .looseObject({
      name: z.string().optional(),
      display_name: z.string().optional(),
      refs: z.looseObject({ thumbnail: z.string().optional(), icon: z.string().optional() }).optional(),
    })
    .optional(),
});

const endedAs = (state: string): Snapshot["history"][number]["result"] | null =>
  state === "finished" || state === "stopped" || state === "error" ? state : null;
const HISTORY = 10;

/** The new snapshot from a poll, carrying the pause start and job history over from the previous one. */
export function buildSnapshot(
  status: z.infer<typeof PrusaStatus>,
  job: z.infer<typeof PrusaJob> | null,
  previous: Snapshot | null,
  now: Date,
): Snapshot {
  const p = status.printer;
  const state = p.state.toLowerCase();
  const remaining = job?.time_remaining ?? status.job?.time_remaining ?? null;
  const current = job
    ? {
        id: job.id,
        name: job.file?.display_name ?? job.file?.name ?? `Job ${job.id}`,
        state: job.state?.toLowerCase() ?? null,
        progress: Math.max(0, Math.min(100, job.progress ?? status.job?.progress ?? 0)),
        timePrintingSec: Math.round(job.time_printing ?? status.job?.time_printing ?? 0),
        timeRemainingSec: remaining === null ? null : Math.round(remaining),
        // Only PrusaLink's own preview paths; anything else is not fetched.
        thumbnail: [job.file?.refs?.thumbnail, job.file?.refs?.icon].find((r) => r && isThumbPath(r)) ?? null,
      }
    : null;
  // The job's own state is the better signal that it ended (the printer may already show IDLE or READY).
  const ended = endedAs(current?.state ?? "") ?? endedAs(state);
  const history = previous?.history ?? [];
  const prevJob = previous?.job ?? null;
  // An end is recorded on the change into it, so a job id the firmware reuses after a reboot is recorded again.
  // Same signal as `ended`: the job's own state first, so IDLE + FINISHED is not recorded again on every poll.
  const prevEnded = previous !== null && (endedAs(prevJob?.state ?? "") ?? endedAs(previous.state)) !== null;
  const prevEndedSame = prevEnded && prevJob?.id === current?.id;
  const entries: Snapshot["history"] = [];
  if (current && ended && !prevEndedSame) {
    entries.push({
      id: current.id,
      name: current.name,
      result: ended,
      endedAt: now.toISOString(),
      durationSec: current.timePrintingSec,
    });
  }
  // A job that vanished between polls (bed cleared within 30 s, printer off at the end) still ended: infer how.
  const prevActive = previous !== null && prevJob !== null && !prevEnded;
  if (previous && prevActive && prevJob && prevJob.id !== current?.id) {
    entries.push({
      id: prevJob.id,
      name: prevJob.name,
      result: prevJob.progress >= 99.5 ? "finished" : "stopped",
      // When it was last seen running; the printer may have been off for days since.
      endedAt: previous.lastSeen,
      durationSec: prevJob.timePrintingSec,
    });
  }
  return {
    state,
    job: current,
    temps: {
      nozzle: p.temp_nozzle ?? null,
      nozzleTarget: p.target_nozzle ?? null,
      bed: p.temp_bed ?? null,
      bedTarget: p.target_bed ?? null,
    },
    pausedSince: state === "paused" ? (previous?.state === "paused" ? previous.pausedSince : now.toISOString()) : null,
    history: [...entries, ...history].slice(0, HISTORY),
    lastSeen: now.toISOString(),
  };
}

/** PrusaLink preview images live under /thumb/ (small or large); nothing else is proxied. */
// Checked after decoding: "%2e%2e" or a backslash would otherwise become a parent segment once the URL is parsed.
// What remains must also survive URL normalisation unchanged.
export function isThumbPath(p: string): boolean {
  if (!/^\/thumb\/[sl]\/[^?#\\]+$/.test(p)) return false;
  let segments: string[];
  try {
    segments = p.split("/").map(decodeURIComponent);
  } catch {
    return false;
  }
  const control = (s: string) => [...s].some((ch) => ch.charCodeAt(0) < 0x20);
  if (segments.slice(1).some((s) => s === "" || s === "." || s === ".." || /[/\\]/.test(s) || control(s))) return false;
  return new URL(p, "http://x").pathname === p;
}

const previousOf = (s: IntegrationSnapshot | null): Snapshot | null => (s?.id === "printer3d" ? s.data : null);

// The printer is often off: a failed poll throws, and the store keeps the last good snapshot ("last seen").
export const printer3d = defineIntegration({
  id: "printer3d",
  name: "3D printer",
  pollIntervalSec: 30,
  configure({ env, fetch }) {
    const c = env.printer3d;
    if (!c) {
      const missing = env.partial.printer3d;
      return {
        ok: false,
        reason: missing ? `missing ${missing.join(", ")}` : "PRUSALINK_URL, PRUSALINK_API_KEY not set",
      };
    }
    return {
      ok: true,
      client: createHttpClient({ baseUrl: c.url, headers: () => ({ "x-api-key": c.apiKey }), fetch, timeoutMs: 8000 }),
    };
  },
  async poll(client, ctx) {
    const status = await client.get("/api/v1/status", PrusaStatus);
    // /api/v1/job answers 204 (empty body, parsed as null) when nothing is loaded.
    const job = status.job ? await client.get("/api/v1/job", PrusaJob.nullable()) : null;
    return buildSnapshot(status, job, previousOf(ctx.previous), ctx.now());
  },
  metrics(d, ctx) {
    const ts = ctx.now().getTime();
    return [
      ...(d.job && d.state === "printing"
        ? [{ series: "printer3d.progress", scope: "printer3d", ts, value: d.job.progress }]
        : []),
      ...(d.temps.nozzle !== null
        ? [{ series: "printer3d.temp.nozzle", scope: "printer3d", ts, value: d.temps.nozzle }]
        : []),
      ...(d.temps.bed !== null ? [{ series: "printer3d.temp.bed", scope: "printer3d", ts, value: d.temps.bed }] : []),
    ];
  },
});
