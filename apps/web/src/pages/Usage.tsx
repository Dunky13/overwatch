import { useState } from "react";
import type { z } from "zod";
import type { UsageResponse } from "@overwatch/protocol";
import { StackedBars, type StackGroup } from "../charts.tsx";
import { delta, tokens, usd } from "../format.ts";
import { HostMark, identity } from "../identity.tsx";
import { HostLink, ProjectLink } from "../links.tsx";
import { Kpi, KpiRow } from "../kpi.tsx";
import { useUsage } from "../queries.ts";
import { AI_FILTERS } from "../nav.ts";
import { PageFilters } from "../pageFilters.tsx";
import { Async, Empty, PageHeader, Sparkline } from "../ui.tsx";

type Usage = z.infer<typeof UsageResponse>;
const RANGES = ["today", "7d", "30d", "90d", "6m"] as const;
const RANGE_LABEL = { today: "Today", "7d": "7d", "30d": "30d", "90d": "90d", "6m": "6m" } as const;
const GROUPS = [
  { id: "host", label: "Machine" },
  { id: "model", label: "Model" },
  { id: "project", label: "Project" },
  { id: "source", label: "Source" },
] as const;
const OTHER = "var(--muted)";

// Colour follows the entity, never its rank: hosts use their identity colour; other groups take palette slots in
// the order the hub returns them (stable for a range), and anything past eight folds into one muted "Other" colour.
export function groupColors(groupBy: string, groups: { key: string; label: string }[]): Map<string, string> {
  const m = new Map<string, string>();
  groups.forEach((g, i) =>
    m.set(g.key, groupBy === "host" ? identity(g.label).color : i < 8 ? `var(--s${i + 1})` : OTHER),
  );
  return m;
}

function Delta({ pct }: { pct: number | null }) {
  const d = delta(pct);
  return <span className={`delta delta-${d.dir}`}>{d.text}</span>;
}

function UsageKpi({
  icon,
  label,
  k,
  fmt,
  note,
}: {
  icon: "bolt" | "gauge" | "thread";
  label: string;
  k: Usage["kpis"]["tokens"];
  fmt: (n: number) => string;
  note?: string | undefined;
}) {
  return (
    <Kpi
      icon={icon}
      label={label}
      value={fmt(k.value)}
      caption={
        <>
          <Delta pct={k.deltaPct} /> <span className="muted">vs previous period</span>
          {note ? <span className="tone-text-warn block">{note}</span> : null}
        </>
      }
    />
  );
}

function Triad({
  title,
  rows,
  fmt,
  color,
}: {
  title: string;
  rows: Usage["models"];
  fmt: (n: number) => string;
  color: (key: string, label: string) => string;
}) {
  return (
    <section className="triad" aria-label={title}>
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <p className="muted small">Nothing in this range.</p>
      ) : (
        <ul>
          {rows.slice(0, 6).map((r) => (
            <li key={r.key}>
              <span className="triad-name" title={r.label}>
                {title === "Machines" ? (
                  <HostMark name={r.label} size={14} />
                ) : (
                  <i className="swatch" style={{ background: color(r.key, r.label) }} aria-hidden="true" />
                )}
                {title === "Machines" ? (
                  <HostLink name={r.label}>{r.label}</HostLink>
                ) : title === "Projects" ? (
                  <ProjectLink hostId={null} project={r.key}>
                    {r.label}
                  </ProjectLink>
                ) : (
                  <span>{r.label}</span>
                )}
              </span>
              <Sparkline
                points={r.daily.map((v, i) => ({ t: i, v }))}
                label={`${r.label} over time`}
                floor={0}
                color={color(r.key, r.label)}
              />
              <b className="mono">{fmt(r.value)}</b>
              <span className="muted small mono">{r.share < 0.01 ? "<1" : Math.round(r.share * 100)}%</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function UsagePage() {
  const [range, setRange] = useState<(typeof RANGES)[number]>("7d");
  const [metric, setMetric] = useState<"tokens" | "cost">("tokens");
  const [groupBy, setGroupBy] = useState<(typeof GROUPS)[number]["id"]>("model");
  const [mode, setMode] = useState<"bar" | "line">("bar");
  const q = useUsage({ range, groupBy, metric });
  const fmt = metric === "cost" ? usd : tokens;
  return (
    <>
      <PageHeader title="AI use" />
      <PageFilters label="Cost or requests" filters={AI_FILTERS} current="cost" />
      <div className="usage-controls">
        <div className="tabs" role="group" aria-label="Range">
          {RANGES.map((r) => (
            <button key={r} type="button" aria-pressed={range === r} onClick={() => setRange(r)}>
              {RANGE_LABEL[r]}
            </button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="Metric">
          <button type="button" aria-pressed={metric === "tokens"} onClick={() => setMetric("tokens")}>
            Tokens
          </button>
          <button type="button" aria-pressed={metric === "cost"} onClick={() => setMetric("cost")}>
            Cost
          </button>
        </div>
      </div>
      <Async q={q} label="Loading usage">
        {(u) => {
          const colors = groupColors(u.groupBy, u.groups);
          const colorOf = (key: string, label: string) =>
            colors.get(key) ?? (u.groupBy === "host" ? identity(label).color : OTHER);
          const labelOf = new Map(u.groups.map((g) => [g.key, g.label]));
          const groups: StackGroup[] = u.days.map((d) => ({
            key: d.date,
            partial: d.partial,
            label: new Date(`${d.date}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" }),
            segs: d.values.map((v) => ({
              name: labelOf.get(v.key) ?? v.key,
              v: v.value,
              color: colors.get(v.key) ?? OTHER,
            })),
          }));
          const total = u.days.reduce((a, d) => a + d.total, 0);
          const peak = u.days.reduce(
            (a, d) => (d.total > a.total ? d : a),
            u.days[0] ?? { date: "", total: 0, partial: false, values: [] },
          );
          return (
            <>
              <p className="muted small usage-range">
                {u.from} to {u.to}
              </p>
              <KpiRow label="Usage summary">
                <UsageKpi icon="bolt" label="Tokens" k={u.kpis.tokens} fmt={tokens} />
                <UsageKpi
                  icon="gauge"
                  label="Cost at API list prices"
                  k={u.kpis.cost}
                  fmt={(n) => (u.unknownModels.length ? `at least ${usd(n)}` : usd(n))}
                  note={
                    u.unknownModels.length
                      ? `without ${u.unknownModels.map((m) => m.model).join(", ")}: no price known`
                      : undefined
                  }
                />
                <UsageKpi icon="thread" label="Sessions" k={u.kpis.sessions} fmt={(n) => String(Math.round(n))} />
              </KpiRow>
              <section className="hero" aria-labelledby="us-t">
                <div className="hero-head">
                  <h2 id="us-t">{metric === "cost" ? "Estimated cost" : "Token activity"}</h2>
                  <div className="usage-controls">
                    <div className="seg" role="group" aria-label="Group by">
                      {GROUPS.map((g) => (
                        <button
                          key={g.id}
                          type="button"
                          aria-pressed={groupBy === g.id}
                          onClick={() => setGroupBy(g.id)}
                        >
                          {g.label}
                        </button>
                      ))}
                    </div>
                    <div className="seg" role="group" aria-label="Chart type">
                      <button type="button" aria-pressed={mode === "bar"} onClick={() => setMode("bar")}>
                        Bars
                      </button>
                      <button type="button" aria-pressed={mode === "line"} onClick={() => setMode("line")}>
                        Lines
                      </button>
                    </div>
                  </div>
                </div>
                {total === 0 ? (
                  <Empty title="No usage in this range">
                    Token counts come from Claude Code, Codex and T3 Code session logs reported by the daemon on each
                    machine.
                  </Empty>
                ) : (
                  <>
                    <p className="sr-only">
                      {fmt(total)} {metric} from {u.from} to {u.to}. Busiest day {peak.date} with {fmt(peak.total)}. Use
                      the arrow keys on a bar or open the data table for every day.
                    </p>
                    <StackedBars
                      groups={groups}
                      label={`${metric} per day, grouped by ${groupBy}`}
                      unit={metric}
                      format={fmt}
                      mode={mode}
                    />
                    <ul className="legend usage-legend">
                      {u.groups.slice(0, 10).map((g) => (
                        <li key={g.key}>
                          <i className="swatch" style={{ background: colorOf(g.key, g.label) }} aria-hidden="true" />
                          {g.label}
                        </li>
                      ))}
                    </ul>
                    {u.days.some((d) => d.partial && d.total > 0) ? (
                      <p className="muted small">The hatched bar is today, still in progress.</p>
                    ) : null}
                  </>
                )}
              </section>
              <div className="triads">
                <Triad
                  title="Models"
                  rows={u.models}
                  fmt={fmt}
                  color={(_k, l) => (u.groupBy === "model" ? colorOf(_k, l) : "var(--s1)")}
                />
                <Triad
                  title="Projects"
                  rows={u.projects}
                  fmt={fmt}
                  color={(k, l) => (u.groupBy === "project" ? colorOf(k, l) : identity(l).color)}
                />
                <Triad title="Machines" rows={u.hosts} fmt={fmt} color={(_k, l) => identity(l).color} />
              </div>
              {u.unknownModels.length > 0 ? (
                <p className="banner banner-warn" role="note">
                  No price known for {u.unknownModels.map((m) => `${m.model} (${tokens(m.tokens)} tokens)`).join(", ")}.
                  Cost excludes them; tokens include them. Prices last verified {u.pricing.verifiedAt}.
                </p>
              ) : (
                <p className="muted small">
                  What this would cost at the API's list prices ({u.pricing.verifiedAt}). A subscription costs its fixed
                  price.
                </p>
              )}
              <details className="drill">
                <summary>Data table</summary>
                <table className="rtable">
                  <thead>
                    <tr>
                      <th scope="col">Day</th>
                      <th scope="col">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {u.days.map((d) => (
                      <tr key={d.date}>
                        <th scope="row" data-label="Day">
                          {d.date}
                          {d.partial ? " (so far)" : ""}
                        </th>
                        <td data-label="Total" className="mono">
                          {fmt(d.total)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            </>
          );
        }}
      </Async>
    </>
  );
}
