// Deterministic identity: every host (or forge, integration) gets one stable colour slot + one glyph, derived from its
// name, so "vega" looks the same in every chart, ribbon and list. Colour is never the only channel: the glyph differs too.
const GLYPHS = [
  "M8 3a5 5 0 1 0 0 10A5 5 0 0 0 8 3Z", // disc
  "M3.5 3.5h9v9h-9Z", // square
  "M8 2.8 13.4 12.8H2.6Z", // triangle
  "M8 2 14 8 8 14 2 8Z", // diamond
  "M6.5 2.5h3v4h4v3h-4v4h-3v-4h-4v-3h4Z", // plus
  "M8 2.2 13 5.1V10.9L8 13.8 3 10.9V5.1Z", // hexagon
  "M8 1.8 9.7 6.3 14.2 8 9.7 9.7 8 14.2 6.3 9.7 1.8 8 6.3 6.3Z", // spark
  "M8 3a5 5 0 1 0 0 10A5 5 0 0 0 8 3Zm0 2.6a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8Z", // ring
] as const;

// Never red, orange, amber or green: those say how something is doing (styles.css, --id1 to --id4).
export const SLOTS = 4;

export function hash(name: string): number {
  let h = 2166136261;
  for (const ch of name) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619);
  }
  // murmur3 finaliser: FNV alone leaves the low bits too similar for short names
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function identity(name: string): { slot: number; glyph: number; color: string } {
  const h = hash(name.toLowerCase());
  const slot = h % SLOTS;
  return { slot, glyph: (h >>> 8) % GLYPHS.length, color: `var(--id${slot + 1})` };
}

export function HostMark({ name, size = 20 }: { name: string; size?: number }) {
  const id = identity(name);
  return (
    <svg className="mark" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ color: id.color }}>
      <rect x="0.5" y="0.5" width="15" height="15" rx="4" className="mark-bg" />
      <path d={GLYPHS[id.glyph]} transform="translate(2.4 2.4) scale(0.7)" fill="currentColor" />
    </svg>
  );
}

export function HostName({ name, size = 18 }: { name: string; size?: number }) {
  return (
    <span className="hostname">
      <HostMark name={name} size={size} />
      <span>{name}</span>
    </span>
  );
}
