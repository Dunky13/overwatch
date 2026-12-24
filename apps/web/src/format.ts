const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

export function bytes(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "n/a";
  let v = Math.abs(n);
  let i = 0;
  while (v >= 1000 && i < UNITS.length - 1) {
    v /= 1000;
    i++;
  }
  const s = i === 0 || v >= 100 ? v.toFixed(0) : String(Number(v.toFixed(digits)));
  return `${n < 0 ? "-" : ""}${s} ${UNITS[i]}`;
}

export const bytesPerSec = (n: number | null | undefined): string =>
  n === null || n === undefined ? "n/a" : `${bytes(n)}/s`;

export function percent(n: number | null | undefined, digits = 0): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "n/a";
  return `${n.toFixed(digits)}%`;
}

export const ratioPercent = (used: number, total: number): number => (total > 0 ? (used / total) * 100 : 0);

const STEPS: [number, string][] = [
  [60, "s"],
  [3600, "m"],
  [86400, "h"],
  [86400 * 30, "d"],
  [86400 * 365, "mo"],
];

// "5m ago", "in 3d". `now` is injectable for tests.
export function relTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "unknown";
  const diff = Math.round((now - t) / 1000);
  const abs = Math.abs(diff);
  if (abs < 5) return "just now";
  let label = `${Math.round(abs / (86400 * 365))}y`;
  let prev = 1;
  for (const [limit, unit] of STEPS) {
    if (abs < limit) {
      label = `${Math.floor(abs / prev)}${unit}`;
      break;
    }
    prev = limit;
  }
  return diff >= 0 ? `${label} ago` : `in ${label}`;
}

export function absTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}

export function duration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return "n/a";
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

// Whole minutes, then hours and minutes: for ages that only refresh with a poll, so seconds would be false precision.
export function minutesShort(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)}h ${min % 60}m`;
}

export const uptime = (sec: number): string => duration(sec).split(" ").slice(0, 2).join(" ");

export function compact(n: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

const PI_FLAGS: [number, string][] = [
  [0x1, "under-voltage now"],
  [0x2, "frequency capped now"],
  [0x4, "throttled now"],
  [0x8, "soft temp limit now"],
  [0x10000, "under-voltage occurred"],
  [0x20000, "frequency cap occurred"],
  [0x40000, "throttling occurred"],
  [0x80000, "soft temp limit occurred"],
];
export const piThrottleFlags = (mask: number): string[] =>
  PI_FLAGS.filter(([bit]) => (mask & bit) !== 0).map(([, l]) => l);

// Last path segments only, so long absolute paths stay scannable.
export function shortPath(p: string, keep = 2): string {
  const parts = p.split("/").filter(Boolean);
  return parts.length <= keep ? p : `…/${parts.slice(-keep).join("/")}`;
}

export function tokens(n: number): string {
  const abs = Math.abs(n);
  const [d, s] =
    abs >= 1e12 ? [1e12, "T"] : abs >= 1e9 ? [1e9, "B"] : abs >= 1e6 ? [1e6, "M"] : abs >= 1e3 ? [1e3, "K"] : [1, ""];
  const v = n / d;
  return `${Number.isInteger(v) || Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(v >= 10 ? 1 : 2)}${s}`;
}

export function usd(n: number): string {
  if (n >= 10_000) return `$${compact(n)}`;
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: n >= 100 ? 0 : 2, maximumFractionDigits: n >= 100 ? 0 : 2 })}`;
}

// The hub reports deltaPct already as a percentage (320 = +320 %). "↑ 202.3%" / "↓ 4%" / "—" when the previous period had nothing to compare to.
export function delta(pct: number | null): { text: string; dir: "up" | "down" | "flat" } {
  if (pct === null || !Number.isFinite(pct)) return { text: "no prior data", dir: "flat" };
  const p = Math.abs(pct);
  const t = p >= 100 ? p.toFixed(0) : p.toFixed(1);
  return pct > 0.0005
    ? { text: `↑ ${t}%`, dir: "up" }
    : pct < -0.0005
      ? { text: `↓ ${t}%`, dir: "down" }
      : { text: "no change", dir: "flat" };
}

// Hub reasons are fragments ("K8S_TOKEN not set", "missing X"); shown before another sentence they need a capital and a stop.
export function sentence(s: string): string {
  const t = s.trim();
  if (!t) return t;
  return `${t[0]?.toUpperCase() ?? ""}${t.slice(1)}${/[.!?]$/.test(t) ? "" : "."}`;
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
