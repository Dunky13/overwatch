import type { ReactNode } from "react";
import { Link } from "react-router";
import { Icon, type IconName } from "./icons.tsx";

// One tick per unit (host, job slot, node); lit ticks are the healthy/active ones.
export function SegMeter({
  lit,
  total,
  label,
  tone = "ok",
}: {
  lit: number;
  total: number;
  label: string;
  tone?: "ok" | "warn" | "bad";
}) {
  const n = Math.min(total, 16);
  const on = total > 16 ? Math.round((lit / total) * n) : lit;
  return (
    <span className="seg-meter" role="img" aria-label={label}>
      {Array.from({ length: n }, (_, i) => (
        <i key={i} className={i < on ? `on tone-${tone}` : ""} />
      ))}
    </span>
  );
}

// Fraction ring: `fraction` of 0..1 is filled.
export function Ring({
  fraction,
  label,
  tone = "ok",
}: {
  fraction: number;
  label: string;
  tone?: "ok" | "warn" | "bad";
}) {
  const f = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  const c = 2 * Math.PI * 9;
  return (
    <svg className="ring" width="34" height="34" viewBox="0 0 24 24" role="img" aria-label={label}>
      <circle cx="12" cy="12" r="9" className="ring-bg" />
      <circle
        cx="12"
        cy="12"
        r="9"
        className={`ring-fg tone-${tone}`}
        strokeDasharray={`${(f * c).toFixed(2)} ${c.toFixed(2)}`}
        transform="rotate(-90 12 12)"
      />
    </svg>
  );
}

export function Kpi({
  icon,
  label,
  value,
  unit,
  caption,
  glyph,
  to,
  tone,
  pressed,
  onPress,
}: {
  icon: IconName;
  label: string;
  value: ReactNode;
  unit?: ReactNode;
  caption?: ReactNode;
  glyph?: ReactNode;
  to?: string;
  tone?: "warn" | "bad";
  pressed?: boolean;
  onPress?: () => void;
}) {
  const body = (
    <>
      <span className="kpi-label">
        <Icon name={icon} size={13} />
        {label}
      </span>
      <span className={`kpi-value${tone ? ` tone-text-${tone}` : ""}`}>
        {value}
        {unit ? <span className="kpi-unit">{unit}</span> : null}
      </span>
      {caption ? <span className="kpi-caption">{caption}</span> : null}
      {glyph ? <span className="kpi-glyph">{glyph}</span> : null}
    </>
  );
  if (onPress)
    return (
      <li className="kpi">
        <button type="button" className="kpi-body" aria-pressed={pressed} onClick={onPress}>
          {body}
        </button>
      </li>
    );
  return (
    <li className="kpi">
      {to ? (
        <Link className="kpi-body" to={to}>
          {body}
        </Link>
      ) : (
        <div className="kpi-body">{body}</div>
      )}
    </li>
  );
}

export const KpiRow = ({ children, label }: { children: ReactNode; label: string }) => (
  <ul className="kpis" aria-label={label}>
    {children}
  </ul>
);

// Discrete ticks filling toward a goal, goal label at the end ("50 % goal"). Slots in use, nodes ready, coverage.
export function SegmentedMeter({
  fraction,
  ticks = 20,
  label,
  goalLabel,
  tone = "ok",
}: {
  fraction: number;
  ticks?: number;
  label: string;
  goalLabel?: string;
  tone?: "ok" | "warn" | "bad";
}) {
  const f = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  const on = Math.round(f * ticks);
  return (
    <span className="segmented" role="img" aria-label={label}>
      <span className="segmented-ticks">
        {Array.from({ length: ticks }, (_, i) => (
          <i key={i} className={i < on ? `on tone-${tone}` : ""} />
        ))}
      </span>
      {goalLabel ? <span className="segmented-goal mono small">{goalLabel}</span> : null}
    </span>
  );
}

// "Cluster  ▮▮▮▮▯▯  7 / 9 nodes ready ›"
export function InlineProgress({
  icon,
  label,
  fraction,
  text,
  to,
  tone = "ok",
}: {
  icon: IconName;
  label: string;
  fraction: number;
  text: string;
  to: string;
  tone?: "ok" | "warn" | "bad";
}) {
  return (
    <Link className="inline-progress" to={to}>
      <span className="ip-label">
        <Icon name={icon} size={14} />
        {label}
      </span>
      <SegmentedMeter fraction={fraction} label={text} tone={tone} />
      <span className="ip-text">{text}</span>
      <Icon name="chevron" size={12} />
    </Link>
  );
}
