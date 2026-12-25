import { useState, type ReactNode } from "react";
import { HostMark, identity } from "./identity.tsx";
import type { useLinkedRow } from "./links.tsx";

/** The axis top for `v`: a round number whose half is round too (4M and 2M rather than 3.83M and 1.91M). Whole-
 * number data never gets a fractional midpoint. */
export function niceMax(v: number, integral = false): number {
  if (!(v > 0)) return integral ? 2 : 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  // Whole-number data skips tops with a fractional half (1 and 5 give 0.5 and 2.5).
  const steps = [1, 2, 4, 5, 10].map((m) => m * mag).filter((m) => !integral || m % 2 === 0);
  return steps.find((m) => m >= v * (1 - 1e-9)) ?? 10 * mag;
}

export type StackGroup = {
  key: string;
  label: string;
  partial?: boolean;
  segs: { name: string; v: number; color: string }[];
};

// Stacked columns (one per day/hour); a 2px surface gap separates segments.
export function StackedBars({
  groups,
  label,
  unit = "",
  format = String,
  mode = "bar",
}: {
  groups: StackGroup[];
  label: string;
  unit?: string;
  format?: (n: number) => string;
  mode?: "bar" | "line";
}) {
  const [active, setActive] = useState<number | null>(null);
  const totals = groups.map((g) => g.segs.reduce((a, s) => a + s.v, 0));
  const values = groups.flatMap((g) => g.segs.map((s) => s.v));
  const max = niceMax(
    Math.max(mode === "line" ? Math.max(0, ...values) : 0, ...(mode === "line" ? [] : totals)),
    values.every(Number.isInteger),
  );
  const step = Math.max(1, Math.ceil(groups.length / 6));
  const tip = active === null ? null : groups[active];
  return (
    <div className="bars-chart">
      <div className="bars-y mono small" aria-hidden="true">
        <span>{format(max)}</span>
        <span>{format(max / 2)}</span>
        <span>0</span>
      </div>
      <div className="bars-plot" role="group" aria-label={label} onPointerLeave={() => setActive(null)}>
        <div className="bars-grid" aria-hidden="true" />
        {groups.map((gr, i) => (
          <div
            key={gr.key}
            className={`stack-col${active === i ? " is-active" : ""}${gr.partial ? " is-partial" : ""}`}
            tabIndex={0}
            role="img"
            aria-label={`${gr.label}${gr.partial ? " (so far)" : ""}: ${format(totals[i] ?? 0)} ${unit}, ${gr.segs
              .filter((s) => s.v > 0)
              .map((s) => `${s.name} ${format(s.v)}`)
              .join(", ")}`}
            onPointerEnter={() => setActive(i)}
            onFocus={() => setActive(i)}
            onBlur={() => setActive(null)}
          >
            {mode === "bar" ? (
              <div className="bar-stack" style={{ height: `${((totals[i] ?? 0) / max) * 100}%` }}>
                {gr.segs
                  .filter((s) => s.v > 0)
                  .map((s) => (
                    <span key={s.name} style={{ flexGrow: s.v, backgroundColor: s.color }} />
                  ))}
              </div>
            ) : null}
          </div>
        ))}
        {mode === "line" ? (
          <svg className="line-overlay" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            {[...new Set(groups.flatMap((g) => g.segs.map((s) => s.name)))].map((name) => {
              const color = groups[0]?.segs.find((s) => s.name === name)?.color ?? "currentColor";
              const pts = groups.map(
                (g, i) =>
                  `${((i + 0.5) / groups.length) * 100},${100 - ((g.segs.find((s) => s.name === name)?.v ?? 0) / max) * 100}`,
              );
              return (
                <polyline
                  key={name}
                  points={pts.join(" ")}
                  fill="none"
                  stroke={color}
                  strokeWidth="2"
                  vectorEffect="non-scaling-stroke"
                  strokeLinejoin="round"
                />
              );
            })}
          </svg>
        ) : null}
        {tip ? (
          <div
            className="bars-tip"
            style={{ left: `${Math.min(Math.max(((active ?? 0) + 0.5) / groups.length, 0.18), 0.82) * 100}%` }}
            role="status"
          >
            <strong>{tip.label}</strong>
            {tip.segs.map((s) => (
              <span key={s.name} className="tip-row">
                <i className="swatch" style={{ background: s.color }} />
                {s.name}
                <b className="mono">{format(s.v)}</b>
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <div className="bars-x mono small" aria-hidden="true">
        {groups.map((gr, i) => (i % step === 0 ? <span key={gr.key}>{gr.label}</span> : null))}
      </div>
    </div>
  );
}

export type HRow = {
  key: string;
  name: string;
  /** Shown instead of the plain name, for a name that is a link. */
  label?: ReactNode;
  frac: number;
  right: ReactNode;
  extra?: ReactNode;
  flag?: boolean;
};

// Horizontal capacity bars: faint gridlines at 25/50/75 %, host colour + glyph.
export function HBars({
  rows,
  label,
  linked,
}: {
  rows: HRow[];
  label: string;
  linked?: ReturnType<typeof useLinkedRow>;
}) {
  return (
    <ul className="hbars" aria-label={label}>
      <li className="hbars-head" aria-hidden="true">
        <span />
        <span className="hbars-scale mono small">
          <span>0</span>
          <span>25</span>
          <span>50</span>
          <span>75</span>
          <span>100%</span>
        </span>
        <span />
      </li>
      {rows.map((r) => (
        <li key={r.key} className="hbar" {...linked?.(r.key)}>
          <span className="hbar-name">
            <HostMark name={r.name.split(" ")[0] ?? r.name} size={16} />
            <span className="hbar-label">{r.label ?? r.name}</span>
            {r.flag ? (
              <span className="flag-low" title="Low space" aria-label="Low space">
                ▲
              </span>
            ) : null}
          </span>
          <span className="hbar-track" role="img" aria-label={`${r.name} ${Math.round(r.frac * 100)} percent used`}>
            <span
              className="hbar-fill"
              style={{
                width: `${Math.max(0, Math.min(1, r.frac)) * 100}%`,
                background:
                  r.frac > 0.95
                    ? "var(--bad)"
                    : r.flag
                      ? "var(--warn)"
                      : identity(r.name.split(" ")[0] ?? r.name).color,
              }}
            />
          </span>
          <span className="hbar-right mono small">{r.right}</span>
        </li>
      ))}
    </ul>
  );
}
