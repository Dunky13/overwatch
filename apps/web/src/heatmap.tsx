export type DayCount = { date: string; count: number };
export type HeatCell = { date: string; count: number; level: 0 | 1 | 2 | 3 | 4; outside: boolean };

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

// Weeks (columns, Monday first) covering the last `days` days ending at `end` (UTC dates). Missing days count as 0.
// Levels are quarters of the busiest day in range, like GitHub.
export function buildHeatmap(
  data: DayCount[],
  days: number,
  end: string,
): { weeks: HeatCell[][]; total: number; busiest: DayCount[]; activeDays: number } {
  const byDate = new Map(data.map((d) => [d.date, d.count]));
  const endT = Date.parse(`${end}T00:00:00Z`);
  const startT = endT - (days - 1) * DAY;
  const firstMonday = startT - ((new Date(startT).getUTCDay() + 6) % 7) * DAY;
  const counts = [...byDate.entries()]
    .filter(([d, c]) => c > 0 && Date.parse(`${d}T00:00:00Z`) >= startT && Date.parse(`${d}T00:00:00Z`) <= endT)
    .map(([, c]) => c);
  const max = Math.max(1, ...counts);
  const level = (c: number): HeatCell["level"] =>
    c <= 0 ? 0 : c <= max * 0.25 ? 1 : c <= max * 0.5 ? 2 : c <= max * 0.75 ? 3 : 4;
  const weeks: HeatCell[][] = [];
  for (let t = firstMonday; t <= endT; t += 7 * DAY) {
    weeks.push(
      Array.from({ length: 7 }, (_, i) => {
        const day = t + i * DAY;
        const outside = day < startT || day > endT;
        const count = outside ? 0 : (byDate.get(iso(day)) ?? 0);
        return { date: iso(day), count, level: outside ? 0 : level(count), outside };
      }),
    );
  }
  const inRange = data.filter(
    (d) => d.count > 0 && Date.parse(`${d.date}T00:00:00Z`) >= startT && Date.parse(`${d.date}T00:00:00Z`) <= endT,
  );
  return {
    weeks,
    total: counts.reduce((a, b) => a + b, 0),
    busiest: inRange.toSorted((a, b) => b.count - a.count).slice(0, 3),
    activeDays: counts.length,
  };
}

export function CommitHeatmap({
  data,
  days,
  end,
  label,
}: {
  data: DayCount[];
  days: number;
  end: string;
  label: string;
}) {
  const h = buildHeatmap(data, days, end);
  const summary = `${label}: ${h.total} commits on ${h.activeDays} of the last ${days} days.${h.busiest.length ? ` Busiest: ${h.busiest.map((b) => `${b.date} (${b.count})`).join(", ")}.` : ""}`;
  return (
    <figure className="heatmap">
      <div className="heat-grid" role="img" aria-label={summary}>
        {h.weeks.map((w) => (
          <div key={w[0]?.date} className="heat-week">
            {w.map((c) => (
              <i
                key={c.date}
                className={`heat-cell lv${c.level}${c.outside ? " is-outside" : ""}`}
                title={c.outside ? undefined : `${c.count} commit${c.count === 1 ? "" : "s"} on ${c.date}`}
              />
            ))}
          </div>
        ))}
      </div>
      <figcaption className="heat-caption small">
        <span className="muted">{summary}</span>
        <span className="heat-legend" aria-hidden="true">
          Less <i className="heat-cell lv0" /> <i className="heat-cell lv1" /> <i className="heat-cell lv2" />{" "}
          <i className="heat-cell lv3" /> <i className="heat-cell lv4" /> More
        </span>
      </figcaption>
    </figure>
  );
}
