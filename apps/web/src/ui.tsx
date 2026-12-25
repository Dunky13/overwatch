import type { UseQueryResult } from "@tanstack/react-query";
import { safeHref } from "./url.ts";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ApiFailure } from "./api.ts";
import { absTime, relTime } from "./format.ts";
import type { Point } from "./series.ts";

export function Time({ iso }: { iso: string | null | undefined }) {
  if (!iso) return <span className="muted">never</span>;
  return (
    <time dateTime={iso} title={absTime(iso)}>
      {relTime(iso)}
    </time>
  );
}

export type Tone = "ok" | "warn" | "bad" | "info" | "muted";
const GLYPH: Record<Tone, string> = { ok: "●", warn: "▲", bad: "■", info: "◆", muted: "○" };

// Status is never color alone: glyph shape + text label.
export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`badge badge-${tone}`}>
      <span aria-hidden="true" className="glyph">
        {GLYPH[tone]}
      </span>
      {children}
    </span>
  );
}

export function PageHeader({ title, children, lede }: { title: string; children?: ReactNode; lede?: string }) {
  useEffect(() => {
    document.title = `${title} · Overwatch`;
  }, [title]);
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {lede ? <p className="lede">{lede}</p> : null}
      </div>
      {children ? <div className="page-actions">{children}</div> : null}
    </header>
  );
}

export function Loading({ label = "Loading" }: { label?: string }) {
  return (
    <div className="state" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      {label}…
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  const issues = error instanceof ApiFailure ? error.issues : [];
  return (
    <div className="state state-error" role="alert">
      <strong>Could not load this.</strong>
      <span>{error.message}</span>
      {issues.length > 0 ? (
        <ul className="mono small">
          {issues.map((i, n) => (
            <li key={n}>
              {i.path ? `${i.path}: ` : ""}
              {i.message}
            </li>
          ))}
        </ul>
      ) : null}
      {onRetry ? (
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="state state-empty">
      <strong>{title}</strong>
      {children ? <div className="muted">{children}</div> : null}
    </div>
  );
}

// Renders loading / error / data for one query. A failed parse surfaces as the error state.
export function Async<T>({
  q,
  label,
  children,
}: {
  q: UseQueryResult<T>;
  label?: string;
  children: (data: T) => ReactNode;
}) {
  if (q.isPending) return <Loading {...(label ? { label } : {})} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return <>{children(q.data)}</>;
}

export function Section({
  title,
  children,
  aside,
  id,
}: {
  title: string;
  children: ReactNode;
  aside?: ReactNode;
  id?: string;
}) {
  const hid = useId();
  return (
    <section aria-labelledby={hid} id={id} className="section">
      <div className="section-head">
        <h2 id={hid}>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Meter({
  value,
  label,
  // The levels at which Home calls a full disk a problem.
  warnAt = 85,
  badAt = 95,
  peak,
}: {
  value: number;
  label: string;
  warnAt?: number;
  badAt?: number;
  /** Highest recent value, drawn as a tick (e.g. the 24 h peak). */
  peak?: number | null;
}) {
  const v = Math.max(0, Math.min(100, value));
  const tone = v >= badAt ? "bad" : v >= warnAt ? "warn" : "ok";
  return (
    <div
      className="meter"
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(v)}
      {...(peak != null ? { "aria-valuetext": `${Math.round(v)}%, 24 h peak ${Math.round(peak)}%` } : {})}
    >
      <div className={`meter-fill tone-${tone}`} style={{ width: `${v}%` }} />
      {peak != null ? (
        <div className="meter-peak" style={{ left: `${Math.max(0, Math.min(100, peak))}%` }} aria-hidden="true" />
      ) : null}
    </div>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [result, setResult] = useState<"Copied" | "Copy failed: select the text" | "">("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const show = (r: typeof result) => {
    clearTimeout(timer.current);
    setResult(r);
    timer.current = setTimeout(() => setResult(""), 2000);
  };
  return (
    <>
      <button
        type="button"
        className="btn"
        onClick={() => {
          // The clipboard API is missing on plain-HTTP pages and may be refused; say so instead of doing nothing.
          void Promise.resolve()
            .then(() => navigator.clipboard.writeText(text))
            .then(
              () => show("Copied"),
              () => show("Copy failed: select the text"),
            );
        }}
      >
        {label}
      </button>
      {/* Always mounted, so screen readers announce the result. */}
      <span className="small muted live-note" role="status">
        {result}
      </span>
    </>
  );
}

// ---------- charts: dependency-free SVG ----------

const W = 100;
function scale(points: Point[], height: number, floor: number | null, ceil: number | null) {
  const ts = points.map((p) => p.t);
  const vs = points.map((p) => p.v);
  const t0 = Math.min(...ts);
  const t1 = Math.max(...ts);
  const lo = floor ?? Math.min(...vs);
  let hi = ceil ?? Math.max(...vs);
  if (hi <= lo) hi = lo + 1;
  const x = (t: number) => (t1 === t0 ? W / 2 : ((t - t0) / (t1 - t0)) * W);
  const y = (v: number) => height - ((Math.min(Math.max(v, lo), hi) - lo) / (hi - lo)) * height;
  return { x, y, lo, hi };
}
const path = (pts: Point[], x: (t: number) => number, y: (v: number) => number) =>
  pts.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.t).toFixed(2)} ${y(p.v).toFixed(2)}`).join(" ");

export function Sparkline({
  points,
  label,
  floor = null,
  ceil = null,
  color,
}: {
  points: Point[];
  label: string;
  floor?: number | null;
  ceil?: number | null;
  color?: string;
}) {
  if (points.length < 2)
    return <div className="spark spark-empty" role="img" aria-label={`${label}: no history yet`} />;
  const H = 20;
  const { x, y } = scale(points, H, floor, ceil);
  const d = path(points, x, y);
  return (
    <svg
      className="spark"
      style={color ? { color } : undefined}
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      <path d={`${d} L${W} ${H} L0 ${H} Z`} className="spark-area" />
      <path d={d} className="spark-line" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function AreaChart({
  points,
  label,
  format,
  floor = null,
  ceil = null,
  color,
}: {
  points: Point[];
  label: string;
  format: (v: number) => string;
  floor?: number | null;
  ceil?: number | null;
  color?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  if (points.length < 2) return <Empty title="No samples in this range yet" />;
  const H = 40;
  const { x, y, lo, hi } = scale(points, H, floor, ceil);
  const d = path(points, x, y);
  const active = hover === null ? null : points[hover];
  const pick = (clientX: number) => {
    const r = box.current?.getBoundingClientRect();
    if (!r || r.width === 0) return;
    const frac = (clientX - r.left) / r.width;
    const t0 = points[0]?.t ?? 0;
    const t1 = points[points.length - 1]?.t ?? 0;
    const target = t0 + frac * (t1 - t0);
    let best = 0;
    for (let i = 1; i < points.length; i++)
      if (Math.abs((points[i]?.t ?? 0) - target) < Math.abs((points[best]?.t ?? 0) - target)) best = i;
    setHover(best);
  };
  const move = (delta: number) =>
    setHover((h) => Math.max(0, Math.min(points.length - 1, (h ?? points.length - 1) + delta)));
  return (
    <figure className="chart" style={color ? { color } : undefined}>
      <div className="chart-grid">
        <div className="chart-y mono small" aria-hidden="true">
          <span>{format(hi)}</span>
          <span>{format(lo)}</span>
        </div>
        <div
          ref={box}
          className="chart-plot"
          tabIndex={0}
          role="img"
          aria-label={`${label}. Use left and right arrow keys to read values.`}
          onPointerMove={(e) => pick(e.clientX)}
          onPointerLeave={() => setHover(null)}
          onBlur={() => setHover(null)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              move(-1);
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              move(1);
            } else if (e.key === "Escape") setHover(null);
          }}
        >
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
            <line x1="0" x2={W} y1={H} y2={H} className="chart-axis" vectorEffect="non-scaling-stroke" />
            <line x1="0" x2={W} y1={H / 2} y2={H / 2} className="chart-gridline" vectorEffect="non-scaling-stroke" />
            <path d={`${d} L${W} ${H} L0 ${H} Z`} className="chart-area" />
            <path d={d} className="chart-line" vectorEffect="non-scaling-stroke" />
          </svg>
          {active ? (
            <>
              <div className="chart-cross" style={{ left: `${x(active.t)}%` }} />
              <div className="chart-dot" style={{ left: `${x(active.t)}%`, top: `${(y(active.v) / H) * 100}%` }} />
              <div className="chart-tip" style={{ left: `${Math.min(Math.max(x(active.t), 15), 85)}%` }} role="status">
                <strong>{format(active.v)}</strong>
                <span className="muted">
                  {new Date(active.t).toLocaleString(undefined, { dateStyle: "short", timeStyle: "medium" })}
                </span>
              </div>
            </>
          ) : null}
        </div>
      </div>
      <figcaption className="chart-x mono small">
        <span>{new Date(points[0]?.t ?? 0).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}</span>
        <span>
          {new Date(points[points.length - 1]?.t ?? 0).toLocaleString(undefined, {
            dateStyle: "short",
            timeStyle: "short",
          })}
        </span>
      </figcaption>
    </figure>
  );
}

// Readable collapsible key/value view for arbitrary JSON (generic daemon sections).
export function JsonTree({ value, name, depth = 0 }: { value: unknown; name?: string; depth?: number }) {
  const label = name === undefined ? null : <span className="jt-key">{name}</span>;
  if (value === null || typeof value !== "object")
    return (
      <div className="jt-row">
        {label}
        <span className={`jt-val mono${typeof value === "string" ? "" : " jt-lit"}`}>
          {typeof value === "string" ? value : String(value)}
        </span>
      </div>
    );
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((v, i) => [String(i), v])
    : Object.entries(value);
  return (
    <details className="jt" open={depth < 1}>
      <summary>
        {label}{" "}
        <span className="muted small">
          {Array.isArray(value) ? `${entries.length} items` : `${entries.length} fields`}
        </span>
      </summary>
      <div className="jt-children">
        {entries.length === 0 ? (
          <span className="muted small">empty</span>
        ) : (
          entries.map(([k, v]) => <JsonTree key={k} name={k} value={v} depth={depth + 1} />)
        )}
      </div>
    </details>
  );
}

// External link that only renders as an anchor for http(s) URLs; anything else degrades to plain text.
export function ExtLink({ href, children }: { href: string | null | undefined; children: ReactNode }) {
  const safe = safeHref(href);
  return safe ? (
    <a href={safe} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );
}

// A labelled native select, shared by the settings forms.
export function Pick({
  label,
  value,
  onChange,
  children,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
    </label>
  );
}
