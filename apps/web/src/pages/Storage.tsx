import { useMemo, useState } from "react";
import { volumeKey } from "@overwatch/protocol";
import { HBars, type HRow } from "../charts.tsx";
import { bytes } from "../format.ts";
import { identity } from "../identity.tsx";
import { useProxmoxData } from "../integrations.ts";
import { Kpi, KpiRow, Ring } from "../kpi.tsx";
import { useHostDetails, useHosts, useIgnoredVolumes, useSetVolumeIgnored } from "../queries.ts";
import { Async, Empty, PageHeader } from "../ui.tsx";

type Disk = { key: string; host: string; mount: string; total: number; used: number; ignored: boolean };
export const LOW_SPACE = 0.85;
export const lowSpace = (d: { total: number; used: number }): boolean => d.total > 0 && d.used / d.total >= LOW_SPACE;

export function StoragePage() {
  const hosts = useHosts();
  const list = hosts.data?.hosts ?? [];
  const details = useHostDetails(list.map((h) => h.id));
  const pve = useProxmoxData();
  const ignoredKeys = useIgnoredVolumes();
  const setIgnored = useSetVolumeIgnored();
  const [tab, setTab] = useState<"all" | "low" | "ignored">("all");
  const [editing, setEditing] = useState(false);
  const [sort, setSort] = useState<"full" | "free" | "name">("full");
  const all: Disk[] = useMemo(() => {
    const out: Disk[] = [];
    const ignoredSet = new Set(ignoredKeys.data?.keys);
    list.forEach((h, i) => {
      const detail = details[i]?.data;
      const add = (d: { mount: string; totalBytes: number; usedBytes: number }, ignored: boolean) =>
        out.push({
          key: volumeKey.host(h.id, d.mount),
          host: h.name,
          mount: d.mount,
          total: d.totalBytes,
          used: d.usedBytes,
          ignored,
        });
      if (detail?.system?.ok) for (const d of detail.system.disks) add(d, false);
      for (const d of detail?.ignoredDisks ?? []) add(d, true);
    });
    for (const s of pve.data?.storage ?? []) {
      const key = volumeKey.pve(s.node, s.storage);
      out.push({
        key,
        host: s.storage,
        mount: `on ${s.node}`,
        total: s.total,
        used: s.used,
        ignored: ignoredSet.has(key),
      });
    }
    return out;
    // details identity changes per render; the length+status signature is enough
  }, [list.map((h) => h.id).join(","), details.map((d) => d.dataUpdatedAt).join(","), pve.data, ignoredKeys.data]);
  const disks = all.filter((d) => !d.ignored);
  const ignored = all.filter((d) => d.ignored);
  const total = disks.reduce((a, d) => a + d.total, 0);
  const used = disks.reduce((a, d) => a + d.used, 0);
  const low = disks.filter(lowSpace);
  const rows = (tab === "ignored" ? ignored : disks)
    .filter((d) => tab !== "low" || lowSpace(d))
    .toSorted((a, b) =>
      sort === "name"
        ? a.host.localeCompare(b.host)
        : sort === "free"
          ? a.total - a.used - (b.total - b.used)
          : b.used / Math.max(1, b.total) - a.used / Math.max(1, a.total),
    );
  const hRows: HRow[] = rows.map((d) => ({
    key: `${d.host}${d.mount}`,
    name: `${d.host} ${d.mount}`,
    frac: d.total ? d.used / d.total : 0,
    flag: !d.ignored && lowSpace(d),
    right:
      editing || d.ignored ? (
        <button
          type="button"
          className="btn btn-quiet"
          disabled={setIgnored.isPending}
          aria-label={`${d.ignored ? "Restore" : "Ignore"} ${d.host} ${d.mount}`}
          onClick={() => setIgnored.mutate({ key: d.key, ignored: !d.ignored })}
        >
          {d.ignored ? "Restore" : "Ignore"}
        </button>
      ) : (
        <>
          <b>{d.total ? ((d.used / d.total) * 100).toFixed(1) : "0"}%</b>{" "}
          <span className="muted">{bytes(d.total - d.used)} free</span>
        </>
      ),
  }));
  const hostTotals = [...Map.groupBy(disks, (d) => d.host)].map(([host, ds]) => ({
    host,
    used: ds.reduce((a, d) => a + d.used, 0),
  }));
  return (
    <>
      <PageHeader title="Storage" />
      <Async q={hosts} label="Loading storage">
        {() =>
          all.length === 0 ? (
            <Empty title="No disks reported yet">
              Disk usage appears once a host daemon reports, or Proxmox storage is configured.
            </Empty>
          ) : (
            <>
              <KpiRow label="Storage summary">
                <Kpi
                  icon="disk"
                  label="Used"
                  value={bytes(used)}
                  caption={`of ${bytes(total)}`}
                  glyph={
                    <Ring
                      fraction={used / Math.max(1, total)}
                      tone={used / Math.max(1, total) >= LOW_SPACE ? "bad" : "ok"}
                      label={`${((used / Math.max(1, total)) * 100).toFixed(0)} percent of all capacity used`}
                    />
                  }
                />
                <Kpi icon="gauge" label="Free" value={bytes(total - used)} caption="across all disks" />
                <Kpi
                  icon="alert"
                  label="Low space"
                  value={low.length}
                  caption="disks at 85% or more"
                  tone={low.length ? "warn" : undefined}
                />
                <Kpi icon="host" label="Disks" value={disks.length} caption={`${hostTotals.length} hosts and pools`} />
              </KpiRow>
              <section className="hero" aria-labelledby="st-t">
                <div className="hero-head">
                  <h2 id="st-t">
                    <span className="big-num">{bytes(used)}</span> <span className="muted">used of {bytes(total)}</span>
                  </h2>
                  <span className="muted small">{bytes(total - used)} free</span>
                </div>
                <div
                  className="stacked-total"
                  role="img"
                  aria-label={hostTotals.map((h) => `${h.host} ${bytes(h.used)}`).join(", ")}
                >
                  {hostTotals.map((h) => (
                    <span
                      key={h.host}
                      title={`${h.host}: ${bytes(h.used)}`}
                      style={{ flexGrow: h.used, background: identity(h.host).color }}
                    />
                  ))}
                </div>
                <div className="hero-head tabs-row">
                  <div className="tabs" role="group" aria-label="View">
                    <button type="button" aria-pressed={tab === "all"} onClick={() => setTab("all")}>
                      All <span className="muted">{disks.length}</span>
                    </button>
                    <button type="button" aria-pressed={tab === "low"} onClick={() => setTab("low")}>
                      ▲ Low space <span className="muted">{low.length}</span>
                    </button>
                    {ignored.length > 0 || tab === "ignored" ? (
                      <button type="button" aria-pressed={tab === "ignored"} onClick={() => setTab("ignored")}>
                        Ignored <span className="muted">{ignored.length}</span>
                      </button>
                    ) : null}
                  </div>
                  <div className="btn-row">
                    {tab === "ignored" ? null : (
                      <button type="button" className="btn btn-quiet" onClick={() => setEditing(!editing)}>
                        {editing ? "Done" : "Edit"}
                      </button>
                    )}
                    <label className="field-inline">
                      <span className="sr-only">Sort</span>
                      <select
                        value={sort}
                        onChange={(e) =>
                          setSort(e.target.value === "free" || e.target.value === "name" ? e.target.value : "full")
                        }
                      >
                        <option value="full">Most full</option>
                        <option value="free">Least free</option>
                        <option value="name">Name</option>
                      </select>
                    </label>
                  </div>
                </div>
                {ignoredKeys.isError ? (
                  <p role="alert" className="small">
                    Could not load ignored volumes, so Proxmox storages are all counted: {ignoredKeys.error.message}
                  </p>
                ) : null}
                {setIgnored.isError ? (
                  <p role="alert" className="small">
                    Could not update ignored volumes: {setIgnored.error.message}
                  </p>
                ) : null}
                {rows.length === 0 ? (
                  <Empty title={tab === "ignored" ? "No ignored volumes" : "Nothing is low on space"} />
                ) : (
                  <HBars rows={hRows} label="Disk usage per host" />
                )}
              </section>
            </>
          )
        }
      </Async>
    </>
  );
}
