import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ChangeEvent as ChangeEventSchema } from "@overwatch/protocol";
import type { z } from "zod";

// Which cached resources a change event makes stale.
const AFFECTED: Record<ChangeEvent["type"], string[]> = {
  report: [
    "overview",
    "discovery",
    "hosts",
    "host",
    "projects",
    "threads",
    "skills",
    "queue",
    "metric",
    "metric-series",
    "usage",
    "activity",
    "project-activity",
    "homelab",
    "pi-updates",
  ],
  integration: [
    "overview",
    "activity",
    "discovery",
    "integrations",
    "integration",
    "actions",
    "metric",
    "metric-series",
    "homelab",
    "pi-updates",
  ],
  plan: ["plans", "plan", "audit", "actions", "activity"],
  job: ["activity", "plan", "plans", "queue", "overview", "pi-updates"],
  host: ["hosts", "host", "overview", "pairings", "discovery", "homelab", "pi-updates"],
  pairing: ["pairings", "overview", "hosts", "discovery", "audit"],
  homelab: ["homelab", "overview"],
  storage: ["storage-ignored", "hosts", "host", "overview"],
};
type ChangeEvent = z.infer<typeof ChangeEventSchema>;

export function invalidateFor(qc: QueryClient, type: ChangeEvent["type"]): void {
  const roots = AFFECTED[type];
  void qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === "string" && roots.includes(q.queryKey[0]) });
}

export type Live = "connecting" | "live" | "offline";

// One EventSource for the app. EventSource reconnects by itself; after every (re)open we invalidate everything,
// since events may have been missed while disconnected. Bursts are coalesced to one invalidation per 400 ms.
export function useLiveEvents(enabled: boolean): Live {
  const qc = useQueryClient();
  const [state, setState] = useState<Live>("connecting");
  useEffect(() => {
    if (!enabled) return;
    const es = new EventSource("/api/events");
    const pending = new Set<ChangeEvent["type"]>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      for (const t of pending) invalidateFor(qc, t);
      pending.clear();
    };
    es.addEventListener("open", () => {
      setState("live");
      void qc.invalidateQueries();
    });
    es.addEventListener("error", () => setState(es.readyState === EventSource.CLOSED ? "offline" : "connecting"));
    es.addEventListener("change", (e) => {
      if (!(e instanceof MessageEvent) || typeof e.data !== "string") return;
      let raw: unknown;
      try {
        raw = JSON.parse(e.data);
      } catch {
        return;
      }
      const parsed = ChangeEventSchema.safeParse(raw);
      if (!parsed.success) return;
      pending.add(parsed.data.type);
      timer ??= setTimeout(flush, 400);
    });
    return () => {
      es.close();
      if (timer) clearTimeout(timer);
    };
  }, [enabled, qc]);
  return state;
}
