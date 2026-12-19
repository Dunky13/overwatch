import { useEffect, useState } from "react";
import { duration } from "../format.ts";
import { usePrinter3dData } from "../integrations.ts";
import { Badge, Meter, Section, Time, type Tone } from "../ui.tsx";

const STATE: Record<string, { label: string; tone: Tone }> = {
  printing: { label: "Printing", tone: "info" },
  paused: { label: "Paused", tone: "warn" },
  finished: { label: "Finished, clear the bed", tone: "ok" },
  stopped: { label: "Stopped", tone: "muted" },
  error: { label: "Error", tone: "bad" },
  attention: { label: "Needs attention", tone: "bad" },
  busy: { label: "Busy", tone: "info" },
  idle: { label: "Idle", tone: "muted" },
  ready: { label: "Ready", tone: "muted" },
};
const RESULT_TONE = { finished: "ok", stopped: "muted", error: "bad" } as const;
// From the time of the reading, so the estimate does not drift with the clock between polls.
export const finishAt = (lastSeen: string, remainingSec: number) =>
  new Date(Date.parse(lastSeen) + remainingSec * 1000).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
const temp = (v: number | null, target: number | null) =>
  v === null ? "n/a" : `${v.toFixed(0)} °C${target ? ` / ${target.toFixed(0)}` : ""}`;

export function Printer3dPanel() {
  const { status, data, pending } = usePrinter3dData();
  const [thumbFailed, setThumbFailed] = useState<string | null>(null);
  // Attention items link to /print#printer3d; scroll once the panel exists.
  const loaded = data !== null;
  useEffect(() => {
    if (loaded && window.location.hash === "#printer3d")
      document.getElementById("printer3d")?.scrollIntoView({ block: "start" });
  }, [loaded]);
  if (pending || status === null || status.status === "not-configured") return null;
  const off = status.status === "error";
  const s = data ? (STATE[data.state] ?? { label: data.state, tone: "muted" as const }) : null;
  const job = data?.job ?? null;
  return (
    <Section
      title="3D printer"
      id="printer3d"
      aside={
        off ? (
          <span className="muted small">
            Off or unreachable
            {data ? (
              <>
                , last seen <Time iso={data.lastSeen} />
              </>
            ) : null}
          </span>
        ) : s ? (
          <Badge tone={s.tone}>{s.label}</Badge>
        ) : undefined
      }
    >
      {!data ? (
        <p className="muted">No reading from the printer yet.</p>
      ) : (
        <div className="p3d">
          {job?.thumbnail && !off && thumbFailed !== job.thumbnail ? (
            <img
              onError={() => setThumbFailed(job.thumbnail)}
              className="p3d-thumb"
              src={`/api/printer3d/thumbnail?${new URLSearchParams({ path: job.thumbnail })}`}
              alt={`Preview of ${job.name}`}
              loading="lazy"
            />
          ) : null}
          <div className="p3d-main">
            {job ? (
              <>
                <p className="p3d-name">{job.name}</p>
                <Meter value={job.progress} label={`${job.name} progress`} warnAt={101} badAt={101} />
                <p className="mono small">
                  {job.progress.toFixed(0)}%
                  <span className="muted">
                    {" "}
                    · printing {duration(job.timePrintingSec)}
                    {job.timeRemainingSec !== null && data.state === "printing" && !off
                      ? ` · ${duration(job.timeRemainingSec)} left, done around ${finishAt(data.lastSeen, job.timeRemainingSec)}`
                      : ""}
                  </span>
                </p>
              </>
            ) : (
              <p className="muted">No job loaded.</p>
            )}
            <dl className="facts">
              <div>
                <dt>Nozzle</dt>
                <dd className="mono">{temp(data.temps.nozzle, data.temps.nozzleTarget)}</dd>
              </div>
              <div>
                <dt>Bed</dt>
                <dd className="mono">{temp(data.temps.bed, data.temps.bedTarget)}</dd>
              </div>
            </dl>
          </div>
        </div>
      )}
      {data && data.history.length > 0 ? (
        <table className="rtable" aria-label="Recent 3D prints">
          <thead>
            <tr>
              <th scope="col">Print</th>
              <th scope="col">Result</th>
              <th scope="col">Duration</th>
              <th scope="col">Ended</th>
            </tr>
          </thead>
          <tbody>
            {data.history.map((h) => (
              <tr key={`${h.id}-${h.endedAt}`}>
                <th scope="row" data-label="Print">
                  {h.name}
                </th>
                <td data-label="Result">
                  <Badge tone={RESULT_TONE[h.result]}>{h.result}</Badge>
                </td>
                <td data-label="Duration" className="mono">
                  {duration(h.durationSec)}
                </td>
                <td data-label="Ended">
                  <Time iso={h.endedAt} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </Section>
  );
}
