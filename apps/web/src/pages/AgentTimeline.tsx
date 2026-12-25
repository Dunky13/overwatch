import { useState } from "react";
import type { z } from "zod";
import type { ThreadList } from "@overwatch/protocol";
import { relTime, plural } from "../format.ts";
import { HostLink, ProjectLink } from "../links.tsx";
import { projectName } from "../threadStats.ts";
import { Empty, Section } from "../ui.tsx";

type Timeline = z.infer<typeof ThreadList>["timelines"][number];
type Lane = Timeline["threads"][number] & { hostId: string; hostName: string };
type Span = Lane["spans"][number];

const RANGES = {
  "24h": { label: "24 h", ms: 86_400_000 },
  "7d": { label: "7 days", ms: 7 * 86_400_000 },
} as const;
type Range = keyof typeof RANGES;
const RANGE_KEYS: Range[] = ["24h", "7d"];
const SHOWN = 15;

const LEGEND = [
  ["completed", "working"],
  ["running", "running now"],
  ["failed", "failed"],
  ["stopped", "stopped"],
] as const;
// Axis labels stay short so a phone-width track still fits them.
const hour = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric" });
const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: "short", day: "numeric" });

/** Grid lines on local wall-clock boundaries: every third hour for a day, midnights for a week (DST-safe). */
export function ticksFor(range: Range, from: number, now: number): number[] {
  const d = new Date(from);
  const out: number[] = [];
  if (range === "24h") {
    d.setMinutes(0, 0, 0);
    while (d.getTime() < from || d.getHours() % 3 !== 0) d.setHours(d.getHours() + 1);
    for (; d.getTime() < now; d.setHours(d.getHours() + 3)) out.push(d.getTime());
  } else {
    d.setHours(0, 0, 0, 0);
    if (d.getTime() < from) d.setDate(d.getDate() + 1);
    for (; d.getTime() < now; d.setDate(d.getDate() + 1)) out.push(d.getTime());
  }
  return out;
}

const lastEnd = (l: Lane) =>
  Math.max(Date.parse(l.spans.at(-1)?.end ?? "") || 0, Date.parse(l.subagents?.spans.at(-1)?.end ?? "") || 0);

/** Lanes with activity (their own or their subagents') inside the window, most recently active first. */
export function lanesIn(timelines: Timeline[], fromMs: number): Lane[] {
  return timelines
    .flatMap((t) => t.threads.map((l) => ({ ...l, hostId: t.hostId, hostName: t.hostName })))
    .filter((l) => [...l.spans, ...(l.subagents?.spans ?? [])].some((s) => Date.parse(s.end) >= fromMs))
    .toSorted((a, b) => lastEnd(b) - lastEnd(a));
}

function Track({
  name,
  spans,
  from,
  now,
  ticks,
}: {
  name: string;
  spans: Span[];
  from: number;
  now: number;
  ticks: number[];
}) {
  const span = now - from;
  const pct = (ms: number) => ((Math.max(from, Math.min(now, ms)) - from) / span) * 100;
  const visible = spans.filter((s) => Date.parse(s.end) >= from);
  const turns = visible.reduce((a, s) => a + s.turns, 0);
  const count = (status: Span["status"]) => visible.filter((s) => s.status === status).length;
  const last = spans.at(-1);
  const outcomes = [
    count("failed") ? `${count("failed")} failed` : "",
    count("stopped") ? `${count("stopped")} stopped` : "",
  ].filter(Boolean);
  return (
    <div
      className="tl-track"
      role="img"
      aria-label={`${name}: ${plural(visible.length, "stretch", "stretches")} of work, ${plural(turns, "turn")}${outcomes.length ? ` (${outcomes.join(", ")})` : ""}, ${last?.status === "running" ? "running now" : `last active ${last ? relTime(last.end) : "never"}`}`}
    >
      {ticks.map((t) => (
        <i key={t} className="tl-grid" style={{ left: `${pct(t)}%` }} />
      ))}
      {visible.map((s) => {
        const left = pct(Date.parse(s.start));
        const end = Math.min(Date.parse(s.end), now);
        return (
          <span
            key={s.start}
            className={`tl-span tl-${s.status}`}
            style={{ left: `${left}%`, width: `${pct(end) - left}%` }}
            title={`${clock(Date.parse(s.start))}–${clock(end)} · ${plural(s.turns, "turn")} · ${s.status}`}
          />
        );
      })}
    </div>
  );
}

export function AgentTimeline({ timelines, now = Date.now() }: { timelines: Timeline[]; now?: number }) {
  const [range, setRange] = useState<Range>("24h");
  const [all, setAll] = useState(false);
  const r = RANGES[range];
  const from = now - r.ms;
  const lanes = lanesIn(timelines, from);
  const shown = all ? lanes : lanes.slice(0, SHOWN);
  const ticks = ticksFor(range, from, now);
  const at = (t: number) => (t - from) / r.ms;
  return (
    <Section
      title="Agent timeline"
      id="timeline"
      aside={
        <div className="seg" role="group" aria-label="Timeline range">
          {RANGE_KEYS.map((k) => (
            <button key={k} type="button" aria-pressed={range === k} onClick={() => setRange(k)}>
              {RANGES[k].label}
            </button>
          ))}
        </div>
      }
    >
      {timelines.map((t) =>
        t.error ? (
          <p key={t.hostId} className="muted small" role="note">
            {t.hostName}: the timeline could not be read ({t.error}).
          </p>
        ) : t.skippedTurns ? (
          <p key={t.hostId} className="muted small" role="note">
            {t.hostName}: {plural(t.skippedTurns, "turn record")} could not be read and{" "}
            {t.skippedTurns === 1 ? "is" : "are"} left out.
          </p>
        ) : null,
      )}
      {lanes.length === 0 ? (
        <Empty title="No T3 Code activity in this range" />
      ) : (
        <>
          <div className="tl">
            <div className="tl-row tl-head" aria-hidden="true">
              <span />
              <div className="tl-axis">
                {/* Labels clear of both ends, where they would be cut off or run into "now"; on a phone-width track the
                    last 14 % is too short for one, so those are marked and hidden there. Grid lines keep every tick. */}
                {ticks
                  .filter((t) => at(t) > 0.05 && at(t) < 0.92)
                  .map((t) => (
                    <span
                      key={t}
                      className={at(t) > 0.86 ? "tl-near-end" : undefined}
                      style={{ left: `${at(t) * 100}%` }}
                    >
                      {range === "24h" ? hour(t) : day(t)}
                    </span>
                  ))}
                <span className="tl-now">now</span>
              </div>
            </div>
            <ul className="tl-lanes">
              {shown.map((l) => {
                const title = l.title ?? "Untitled thread";
                return (
                  <li key={`${l.hostId}/${l.id}`} className="tl-lane">
                    <div className="tl-row">
                      <div className="tl-label">
                        <span className="tl-title" title={l.title ?? l.id}>
                          {title}
                        </span>
                        <span className="muted small">
                          <ProjectLink hostId={l.hostId} project={l.project}>
                            {projectName(l.project)}
                          </ProjectLink>{" "}
                          · <HostLink name={l.hostName}>{l.hostName}</HostLink>
                          {l.fork ? " · fork" : ""}
                        </span>
                      </div>
                      <Track name={title} spans={l.spans} from={from} now={now} ticks={ticks} />
                    </div>
                    {l.subagents ? (
                      <div className="tl-row tl-sub">
                        <span className="tl-label muted small">{plural(l.subagents.count, "subagent")}</span>
                        <Track
                          name={`${plural(l.subagents.count, "subagent")} of ${title}`}
                          spans={l.subagents.spans}
                          from={from}
                          now={now}
                          ticks={ticks}
                        />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
          <p className="tl-legend muted small" aria-hidden="true">
            {LEGEND.map(([status, text]) => (
              <span key={status}>
                <i className={`tl-key tl-${status}`} />
                {text}
              </span>
            ))}
          </p>
          {lanes.length > SHOWN ? (
            <button type="button" className="linkish attn-more" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? "Show fewer" : `Show ${lanes.length - SHOWN} more`}
            </button>
          ) : null}
        </>
      )}
    </Section>
  );
}
