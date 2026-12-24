import { useMemo } from "react";
import { bytes, bytesPerSec, percent } from "./format.ts";
import { useMetric } from "./queries.ts";
import { seriesUnit, toPoints, type Unit } from "./series.ts";
import { AreaChart, ErrorState, Loading } from "./ui.tsx";
import { rangeStart } from "./useSeries.ts";

export const UNIT_FORMAT: Record<Unit, (v: number) => string> = {
  percent: (v) => percent(v, Number.isInteger(v) || v >= 10 ? 0 : 1),
  bytesPerSec: bytesPerSec,
  celsius: (v) => `${v.toFixed(0)} °C`,
  ms: (v) => `${v.toFixed(v < 10 ? 1 : 0)} ms`,
  count: (v) => (Number.isInteger(v) ? `${v}` : v.toFixed(1)),
  bytes: (v) => bytes(v),
  load: (v) => v.toFixed(2),
};

export const SERIES_LABEL: Record<string, string> = {
  "host.cpu": "CPU",
  "host.mem": "Memory",
  "host.gpu": "GPU",
  "host.gpu.mem": "GPU memory",
  "host.gpu.temp": "Hottest GPU",
  "host.load1": "Load (1 min)",
  "host.disk.max": "Fullest disk",
  "host.net.rx": "Network in",
  "host.net.tx": "Network out",
  "host.temp.max": "Hottest sensor",
  "containers.running": "Running containers",
  "projects.dirty": "Projects with uncommitted work",
  "projects.total": "Projects",
  "skills.count": "Skills",
  "agent.queue.running": "Agent jobs running",
  "agent.queue.waiting": "Agent jobs waiting",
  "agent.job.wait": "Agent job wait",
  "agent.job.peakmem": "Agent job peak memory",
  "llm.threads.active24h": "LLM threads active in 24 h",
  "llm.threads.total": "LLM threads total",
  "project.commit": "Commits per day",
  "gateway.delay": "Gateway latency",
  "gateway.loss": "Gateway loss",
  "dhcp.leases": "DHCP leases",
  "k3s.pods.not-ready": "Pods not ready",
  "printer.ink": "Ink level",
  "printer.pages": "Pages printed",
  "printer3d.progress": "3D print progress",
  "printer3d.temp.bed": "3D printer bed",
  "printer3d.temp.nozzle": "3D printer nozzle",
  "proxmox.guest.cpu": "Container CPU",
  "proxmox.guest.mem": "Container memory",
  "proxmox.guest.running": "Container running (1 = yes)",
  "proxmox.node.cpu": "Proxmox node CPU",
  "proxmox.storage.used": "Proxmox storage used",
  "iface.rx": "Firewall traffic in",
  "iface.tx": "Firewall traffic out",
  "ci.duration": "CI run time",
  "pr.open": "Open pull requests",
  "k3s.node.cpu": "Cluster node CPU",
  "k3s.restarts": "Pod restarts",
  "tailscale.devices.online": "Tailscale devices online",
  "tailscale.devices.total": "Tailscale devices",
};
export const seriesLabel = (s: string): string => SERIES_LABEL[s] ?? s;

export function MetricChart({
  series,
  host,
  rangeMs,
  title,
  color,
}: {
  series: string;
  host?: string | undefined;
  rangeMs: number;
  title?: string;
  color?: string;
}) {
  const from = useMemo(() => rangeStart(rangeMs), [rangeMs]);
  const q = useMetric(series, host, from);
  const unit = seriesUnit(series);
  const name = title ?? seriesLabel(series);
  return (
    <div className="chart-card">
      <h3>{name}</h3>
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <AreaChart
          {...(color ? { color } : {})}
          points={toPoints(q.data)}
          label={name}
          format={UNIT_FORMAT[unit]}
          floor={unit === "percent" || unit === "count" || unit === "bytes" || unit === "bytesPerSec" ? 0 : null}
          ceil={unit === "percent" && series !== "gateway.loss" ? 100 : null}
        />
      )}
    </div>
  );
}
