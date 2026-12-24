import { useMemo, useState } from "react";
import { UNIT_FORMAT, seriesLabel, MetricChart } from "../metricChart.tsx";
import { useProxmoxData } from "../integrations.ts";
import { useHosts, useMetric, useMetricCatalog } from "../queries.ts";
import { seriesUnit, toPoints } from "../series.ts";
import { Async, Empty, PageHeader, Section } from "../ui.tsx";
import { RANGES, rangeStart } from "../useSeries.ts";

export function MetricsPage() {
  const cat = useMetricCatalog();
  const hosts = useHosts();
  const [series, setSeries] = useState("host.cpu");
  const [scope, setScope] = useState("");
  const [range, setRange] = useState<(typeof RANGES)[number]["id"]>("24h");
  const rangeMs = RANGES.find((r) => r.id === range)?.ms ?? 0;
  const scopes = cat.data?.series.find((s) => s.series === series)?.scopes ?? [];
  const effectiveScope = scopes.includes(scope) ? scope : (scopes[0] ?? "");
  const pve = useProxmoxData();
  const hostName = (s: string) => {
    const guest = series.startsWith("proxmox.guest.") ? pve.data?.guests.find((g) => String(g.vmid) === s) : undefined;
    if (guest) return guest.name;
    const [h = "", ...rest] = s.split(":");
    const name = hosts.data?.hosts.find((x) => x.id === h)?.name;
    return name ? [name, ...rest].join(": ") : s;
  };
  const from = useMemo(() => rangeStart(rangeMs), [rangeMs]);
  const data = useMetric(series, effectiveScope || undefined, from);
  const pts = data.data ? toPoints(data.data) : [];
  const fmt = UNIT_FORMAT[seriesUnit(series)];
  return (
    <>
      <PageHeader title="Charts" />
      <Async q={cat} label="Loading series">
        {(c) =>
          c.series.length === 0 ? (
            <Empty title="No metrics yet">Samples appear after the first daemon report or integration poll.</Empty>
          ) : (
            <>
              <div className="filters">
                <label className="field">
                  <span>Show</span>
                  <select value={series} onChange={(e) => setSeries(e.target.value)}>
                    {c.series.map((s) => (
                      <option key={s.series} value={s.series}>
                        {seriesLabel(s.series)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Of</span>
                  <select
                    value={effectiveScope}
                    onChange={(e) => setScope(e.target.value)}
                    disabled={scopes.length <= 1}
                  >
                    {scopes.map((s) => (
                      <option key={s} value={s}>
                        {hostName(s)}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="seg" role="group" aria-label="Time range">
                  {RANGES.map((r) => (
                    <button key={r.id} type="button" aria-pressed={range === r.id} onClick={() => setRange(r.id)}>
                      {r.label}
                    </button>
                  ))}
                </div>
              </div>
              <Section
                title={seriesLabel(series)}
                aside={
                  pts.length ? (
                    <span className="muted small">
                      Now <b className="mono">{fmt(pts[pts.length - 1]?.v ?? 0)}</b>, highest{" "}
                      <b className="mono">{fmt(Math.max(...pts.map((p) => p.v)))}</b>
                    </span>
                  ) : null
                }
              >
                <MetricChart
                  series={series}
                  host={effectiveScope || undefined}
                  rangeMs={rangeMs}
                  title={`${seriesLabel(series)}, ${hostName(effectiveScope)}`}
                />

                <details className="data-table">
                  <summary>Data table</summary>
                  <table className="rtable">
                    <thead>
                      <tr>
                        <th scope="col">Time</th>
                        <th scope="col">Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pts
                        .slice(-50)
                        .toReversed()
                        .map((p) => (
                          <tr key={p.t}>
                            <th scope="row" data-label="Time">
                              {new Date(p.t).toLocaleString()}
                            </th>
                            <td data-label="Value" className="mono">
                              {fmt(p.v)}
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </details>
              </Section>
            </>
          )
        }
      </Async>
    </>
  );
}
