import { useState } from "react";
import type { z } from "zod";
import type { PrinterInfo } from "@overwatch/protocol";
import { usePrinterData } from "../integrations.ts";
import { MetricChart } from "../metricChart.tsx";
import { mediaIppLabel, sizeFromMm } from "../printSettings.ts";
import { Badge, ExtLink, Section, type Tone } from "../ui.tsx";

type Info = z.infer<typeof PrinterInfo>;
type Marker = Info["markers"][number];

export function statusLabel(info: Info | null, off: boolean): { text: string; tone: Tone } {
  if (off) return { text: "Off", tone: "muted" };
  if (!info) return { text: "Unknown", tone: "muted" };
  if (info.state === "stopped") return { text: "Stopped", tone: "bad" };
  if (info.state === "processing") return { text: "Printing", tone: "info" };
  if (info.powerSave) return { text: "Power save", tone: "ok" };
  return { text: "Ready", tone: "ok" };
}

function InkBar({ m }: { m: Marker }) {
  const level = m.level;
  const low = level !== null && level <= Math.max(m.low ?? 0, 10);
  const note =
    level !== null
      ? `${level}%`
      : m.refilled === true || m.state?.startsWith("refilled")
        ? "unknown (refilled)"
        : "unknown";
  return (
    <li className="ink">
      <span className="ink-name">
        {m.name}
        {m.cartridge ? <span className="muted small"> {m.cartridge}</span> : null}
      </span>
      <span
        className={`ink-bar${level === null ? " ink-unknown" : ""}`}
        role={level === null ? "img" : "meter"}
        aria-label={`${m.name} ${note}`}
        {...(level === null ? {} : { "aria-valuenow": level, "aria-valuemin": 0, "aria-valuemax": 100 })}
      >
        {level !== null ? (
          <span className="ink-fill" style={{ width: `${level}%` }}>
            {m.colors.map((c) => (
              <i key={c} style={{ background: c }} />
            ))}
          </span>
        ) : null}
      </span>
      <b className={low ? "tone-text-bad" : ""}>{note}</b>
    </li>
  );
}

const fmt = (n: number) => n.toLocaleString("en");
const uptime = (s: number) =>
  s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` : `${Math.floor(s / 60)} min`;

type Issue = { key: string; text: string; tone: "bad" | "warn" | "info" };
// Alerts plus warning/error state reasons, worst first. `-report` reasons are informational and never listed here.
export function issuesOf(info: Info | null): Issue[] {
  if (!info) return [];
  const rank = { bad: 0, warn: 1, info: 2 };
  return [
    ...info.alerts.map((a) => ({
      key: `a:${a.source}:${a.id ?? a.text}`,
      text: a.text,
      tone: a.severity === "error" ? ("bad" as const) : a.severity === "info" ? ("info" as const) : ("warn" as const),
    })),
    ...info.stateReasons
      .filter((r) => r.severity !== "report")
      .map((r) => ({
        key: `r:${r.keyword}`,
        text: r.text,
        tone: r.severity === "error" ? ("bad" as const) : ("warn" as const),
      })),
  ].toSorted((x, y) => rank[x.tone] - rank[y.tone]);
}

export function PrinterPanel() {
  const { status, data, pending } = usePrinterData();
  const [history, setHistory] = useState(false);
  if (pending || status === null || status.status === "not-configured") return null;
  const off = status.status === "error";
  const issues = issuesOf(data);
  const reports = data?.stateReasons.filter((r) => r.severity === "report") ?? [];
  const c = data?.counters;
  return (
    <Section title="Printer" id="printer-panel">
      {issues.length > 0 ? (
        <ul className="print-alerts" aria-label="Printer alerts">
          {issues.map((i) => (
            <li key={i.key}>
              <Badge tone={i.tone}>{i.text}</Badge>
            </li>
          ))}
        </ul>
      ) : null}
      {reports.length > 0 ? (
        <p className="muted small">Printer reports: {reports.map((r) => r.text).join(", ")}</p>
      ) : null}
      {data ? (
        <>
          {data.markers.length > 0 ? (
            <ul className="inks" aria-label="Ink levels">
              {data.markers.map((m) => (
                <InkBar key={m.name} m={m} />
              ))}
            </ul>
          ) : null}
          {data.trays.length > 0 ? (
            <ul className="rows" aria-label="Paper trays">
              {data.trays.map((t) => (
                <li key={t.name} className="row print-row">
                  <span className="row-main">
                    <strong>{t.name}</strong>
                    <span className="muted small">
                      {[sizeFromMm(t.widthMm, t.heightMm), t.mediaType ? mediaIppLabel(t.mediaType) : null]
                        .filter(Boolean)
                        .join(", ") || "No paper size reported"}
                    </span>
                  </span>
                  {t.status === "empty" ? (
                    <Badge tone="warn">Empty</Badge>
                  ) : t.status === "ok" ? (
                    <Badge tone="ok">Has paper</Badge>
                  ) : (
                    <span />
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="small">
            {data.ewsUrl ? <ExtLink href={data.ewsUrl}>Printer web page</ExtLink> : null}
            {data.ewsUrl && data.supplyUrl ? " · " : null}
            {data.supplyUrl ? <ExtLink href={data.supplyUrl}>Ink &amp; supplies</ExtLink> : null}
          </p>
          <details>
            <summary>Counters &amp; details</summary>
            {c ? (
              <dl className="print-counters" aria-label="Page counters">
                {/* No black & white counter: HP reports MonochromeImpressions 0 while the total is higher. */}
                {(
                  [
                    ["Pages", c.total],
                    ["Colour", c.color],
                    ["One-sided sheets", c.simplexSheets],
                    ["Two-sided sheets", c.duplexSheets],
                    ["Jams", c.jams],
                    ["Mispicks", c.mispicks],
                    ["Scans", c.scans],
                    ["Flatbed scans", c.flatbedScans],
                    ["Feeder scans", c.adfScans],
                  ] as const
                ).map(([k, v]) => (
                  <div key={k}>
                    <dt className="muted small">{k}</dt>
                    <dd>{fmt(v)}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            <p className="muted small">
              {[
                data.model,
                data.firmware ? `firmware ${data.firmware}` : null,
                data.ppm.mono !== null ? `${data.ppm.mono} ppm black` : null,
                data.ppm.color !== null ? `${data.ppm.color} ppm colour` : null,
                data.uptimeSec !== null && !off ? `up ${uptime(data.uptimeSec)}` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </details>
          {data.markers.some((m) => m.level !== null) ? (
            <details onToggle={(e) => setHistory(e.currentTarget.open)}>
              <summary>Ink history</summary>
              {history
                ? data.markers.map((m) => (
                    <MetricChart
                      key={m.name}
                      series="printer.ink"
                      host={m.name}
                      rangeMs={30 * 86_400_000}
                      title={`${m.name}, 30 days`}
                    />
                  ))
                : null}
            </details>
          ) : null}
        </>
      ) : (
        <p className="muted small">No reading yet{status.lastError ? `: ${status.lastError}` : ""}.</p>
      )}
    </Section>
  );
}
