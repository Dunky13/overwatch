import { useId, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { AttentionItem, IntegrationStatus, Severity } from "@overwatch/protocol";
import { GroupedBars, HostLegend } from "../charts.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { useForgesData, useK3sData, useOpnsenseData, useProxmoxData, useTailscaleData } from "../integrations.ts";
import { InlineProgress, Kpi, KpiRow, Ring, SegMeter } from "../kpi.tsx";
import { RecentWork } from "../recent.tsx";
import { UNIT_FORMAT } from "../metricChart.tsx";
import { DiscoveredStrip } from "../onboarding.tsx";
import { relTime } from "../format.ts";
import { useHosts, useOverview } from "../queries.ts";
import { bucketByHost } from "../series.ts";
import {
  agentCommand,
  agentPrompt,
  commonLocation,
  forAgent,
  SEV_LABEL,
  silentHosts,
  type AgentLocation,
} from "../agentPrompt.ts";
import { Async, CopyButton, Empty, PageHeader, Section } from "../ui.tsx";
import { HOUR, useHostSeries } from "../useSeries.ts";

const RANK: Record<Severity, number> = { critical: 0, warn: 1, info: 2 };
const SEV_GLYPH: Record<Severity, string> = { critical: "■", warn: "▲", info: "◆" };
const SOURCE_LABEL: Record<AttentionItem["source"]["type"], string> = {
  host: "Host",
  project: "Project",
  integration: "Integration",
  thread: "LLM thread",
  job: "Agent job",
  guest: "Guest",
  repo: "Repo",
};
const SOURCE_ICON: Record<AttentionItem["source"]["type"], IconName> = {
  host: "host",
  project: "folder",
  integration: "cloud",
  thread: "thread",
  job: "queue",
  guest: "chip",
  repo: "git",
};

// Server order is kept within a severity (it is already ranked); severity is the primary key.
export const rankAttention = (items: AttentionItem[]): AttentionItem[] =>
  items
    .map((it, i) => ({ it, i }))
    .toSorted((a, b) => RANK[a.it.severity] - RANK[b.it.severity] || a.i - b.i)
    .map((x) => x.it);

// Enough to sit beside the fleet chart; the rest is one click away.
const ATTN_SHOWN = 8;

// One line per item: severity glyph, source icon, short sentence, chevron. Detail lives in the tooltip.
export function AttentionList({ items }: { items: AttentionItem[] }) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return <Empty title="Nothing needs you right now" />;
  const ranked = rankAttention(items);
  const hidden = ranked.length - ATTN_SHOWN;
  return (
    <>
      <ol className="attn-list" aria-label="Items needing attention, most urgent first">
        {(all ? ranked : ranked.slice(0, ATTN_SHOWN)).map((it) => (
          <li key={it.id}>
            <Link to={it.source.href} className={`attn-row sev-${it.severity}`} title={it.detail}>
              <span className="attn-sev" aria-hidden="true">
                {SEV_GLYPH[it.severity]}
              </span>
              <span className="sr-only">{SEV_LABEL[it.severity]}</span>
              <Icon name={SOURCE_ICON[it.source.type]} size={14} />
              <span className="sr-only">{SOURCE_LABEL[it.source.type]}</span>
              <span className="attn-text">{it.title}</span>
              <Icon name="chevron" size={12} />
            </Link>
          </li>
        ))}
      </ol>
      {hidden > 0 ? (
        <button type="button" className="linkish attn-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${hidden} more`}
        </button>
      ) : null}
    </>
  );
}

// What the owner typed, with the place and picks it was written for, so live updates cannot shift it underneath.
type PromptEdit = { text: string; where: AgentLocation; picks: string };

export function FixWithAgent({ items, id }: { items: AttentionItem[]; id?: string }) {
  // null follows the live list, so new items are picked; any tick freezes the picks to an explicit set.
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [edit, setEdit] = useState<PromptEdit | null>(null);
  const cmdId = useId();
  const ranked = rankAttention(forAgent(items));
  const chosen = picked ? ranked.filter((it) => picked.has(it.id)) : ranked;
  const picks = chosen.map((it) => it.id).join("\n");
  const where = edit?.where ?? commonLocation(chosen, silentHosts(items));
  const prompt = edit?.text ?? agentPrompt(chosen, window.location.origin);
  const command = agentCommand(prompt, where.path);
  const toggle = (itemId: string) => {
    const next = new Set(chosen.map((it) => it.id));
    if (next.has(itemId)) next.delete(itemId);
    else next.add(itemId);
    setPicked(next);
  };
  return (
    <Section
      id={id}
      title="Fix with agent"
      aside={
        ranked.length > 0 ? (
          <button
            type="button"
            className="linkish fix-link"
            onClick={() => setPicked(chosen.length === ranked.length ? new Set() : null)}
          >
            {chosen.length === ranked.length ? "Pick none" : "Pick all"}
          </button>
        ) : null
      }
    >
      <p className="muted small">
        Builds a Claude Code prompt from the items you pick. Nothing runs from the browser: paste the command into bash
        or zsh{" "}
        {where.host
          ? `on ${where.host.name}${where.path ? `; it starts in ${where.path}` : ""}.`
          : "on the machine the items concern."}
      </p>
      {ranked.length > 0 ? (
        <fieldset className="fix-items">
          <legend>Items</legend>
          {ranked.map((it) => (
            <label key={it.id} className="check">
              <input type="checkbox" checked={chosen.includes(it)} onChange={() => toggle(it.id)} />
              <span>
                <span className="sr-only">{SEV_LABEL[it.severity]}: </span>
                {it.title}
              </span>
            </label>
          ))}
        </fieldset>
      ) : (
        <p className="muted">No items left to fix.</p>
      )}
      {chosen.length === 0 && edit === null ? (
        ranked.length > 0 ? (
          <p className="muted">Pick at least one item.</p>
        ) : null
      ) : (
        <div className="stack">
          <label className="field">
            <span>Prompt</span>
            <textarea
              rows={10}
              value={prompt}
              onChange={(e) => setEdit({ text: e.target.value, where, picks: edit?.picks ?? picks })}
            />
          </label>
          <div className="field">
            <span id={cmdId}>Command</span>
            <pre className="mono small fix-cmd" role="region" aria-labelledby={cmdId} tabIndex={0}>
              {command}
            </pre>
          </div>
          <div className="btn-row">
            <CopyButton text={command} label="Copy command" />
            <CopyButton text={prompt} label="Copy prompt" />
            {edit !== null ? (
              <button type="button" className="linkish fix-link" onClick={() => setEdit(null)}>
                Reset prompt
              </button>
            ) : null}
            {/* Mounted while the prompt shows, so screen readers announce the note when it appears. */}
            <span className="muted small live-note" role="status">
              {edit !== null && edit.picks !== picks
                ? "The picks changed after you edited the prompt. Reset prompt to rebuild it from the picks."
                : ""}
            </span>
          </div>
        </div>
      )}
    </Section>
  );
}

type Metric = "host.cpu" | "host.mem" | "host.net.rx";
const METRICS: { id: Metric; label: string }[] = [
  { id: "host.cpu", label: "CPU" },
  { id: "host.mem", label: "Memory" },
  { id: "host.net.rx", label: "Network in" },
];

function FleetChart() {
  const hosts = useHosts();
  const [metric, setMetric] = useState<Metric>("host.cpu");
  const list = useMemo(() => (hosts.data?.hosts ?? []).map((h) => ({ id: h.id, name: h.name })), [hosts.data]);
  const series = useHostSeries(metric, list, HOUR);
  const unit = metric === "host.net.rx" ? "bytesPerSec" : "percent";
  const groups = useMemo(
    () =>
      bucketByHost(series, Date.now(), 5 * 60_000, 12).map((b) => ({
        key: b.key,
        label: new Date(b.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        values: b.values,
      })),
    [series],
  );
  const max = unit === "percent" ? 100 : Math.max(1024, ...groups.flatMap((g) => g.values.map((v) => v.v ?? 0)));
  const latest = (name: string) =>
    groups
      .toReversed()
      .flatMap((g) => g.values)
      .find((v) => v.name === name && v.v !== null)?.v ?? null;
  return (
    <section className="hero" aria-labelledby="hero-t">
      <div className="hero-head">
        <h2 id="hero-t">Fleet, last hour</h2>
        <div className="seg" role="group" aria-label="Metric">
          {METRICS.map((m) => (
            <button key={m.id} type="button" aria-pressed={metric === m.id} onClick={() => setMetric(m.id)}>
              {m.label}
            </button>
          ))}
        </div>
      </div>
      {list.length === 0 ? (
        <Empty title="No hosts reporting yet" />
      ) : (
        <>
          <ul className="hero-now">
            {list.map((h) => (
              <li key={h.id}>
                <HostLegend hosts={[h.name]} />
                <b className="mono">{latest(h.name) === null ? "n/a" : UNIT_FORMAT[unit](latest(h.name) ?? 0)}</b>
              </li>
            ))}
          </ul>
          <GroupedBars
            groups={groups}
            hosts={list.map((h) => h.name)}
            format={UNIT_FORMAT[unit]}
            max={max}
            label={`${METRICS.find((m) => m.id === metric)?.label ?? ""} per host, 5 minute buckets`}
          />
        </>
      )}
    </section>
  );
}

function ServiceRow({
  icon,
  name,
  status,
  value,
  unit,
  link,
  linkTo,
  age,
  to,
}: {
  icon: IconName;
  name: string;
  status: IntegrationStatus | null;
  value: ReactNode;
  unit: string;
  link: string;
  linkTo: string;
  age: string | null;
  to: string;
}) {
  const state = status?.status ?? "not-configured";
  return (
    <li className="service">
      <Link to={to} className="service-main">
        <span className="service-name">
          <Icon name={icon} size={15} />
          {name}
        </span>
        <span className={`service-status st-${state}`}>
          <i aria-hidden="true" />
          {state === "ok" ? "Ready" : state === "error" ? "Error" : "Not configured"}
        </span>
        <span className="service-num">
          {state === "not-configured" ? null : (
            <>
              <b>{value}</b> <span className="muted">{unit}</span>
            </>
          )}
        </span>
      </Link>
      <Link to={linkTo} className="service-link">
        {link}
      </Link>
      <span className="service-age muted">{age ?? ""}</span>
    </li>
  );
}

function Services({ integrations }: { integrations: IntegrationStatus[] }) {
  const pve = useProxmoxData();
  const opn = useOpnsenseData();
  const forges = useForgesData();
  const k3s = useK3sData();
  const ts = useTailscaleData();
  const st = (id: IntegrationStatus["id"]) => integrations.find((i) => i.id === id) ?? null;
  const age = (id: IntegrationStatus["id"]) => (st(id)?.lastPollAt ? relTime(st(id)?.lastPollAt) : null);
  const guestsRunning = pve.data?.guests.filter((g) => !g.template && g.status === "running").length ?? "—";
  const gw = opn.data?.gateways[0];
  const failing =
    forges.data?.forges.flatMap((f) => f.repos).filter((r) => r.defaultBranchCi === "failure").length ?? "—";
  return (
    <ul className="services">
      <ServiceRow
        icon="chip"
        name="Proxmox"
        status={st("proxmox")}
        value={guestsRunning}
        unit="guests running"
        link="Guests"
        linkTo="/homelab"
        age={age("proxmox")}
        to="/homelab"
      />
      <ServiceRow
        icon="globe"
        name="OPNsense"
        status={st("opnsense")}
        value={gw?.delayMs != null ? gw.delayMs.toFixed(1) : "—"}
        unit="ms gateway"
        link="Gateways"
        linkTo="/homelab"
        age={age("opnsense")}
        to="/homelab"
      />
      <ServiceRow
        icon="git"
        name="Forges"
        status={st("forges")}
        value={failing}
        unit="failing CI"
        link="Repos"
        linkTo="/dev"
        age={age("forges")}
        to="/dev"
      />
      <ServiceRow
        icon="queue"
        name="k3s"
        status={st("k3s")}
        value={k3s.data ? `${k3s.data.nodes.filter((n) => n.ready).length}/${k3s.data.nodes.length}` : "—"}
        unit="nodes ready"
        link="Cluster"
        linkTo="/cluster"
        age={age("k3s")}
        to="/cluster"
      />
      <ServiceRow
        icon="cloud"
        name="Tailscale"
        status={st("tailscale")}
        value={ts.data ? ts.data.devices.filter((d) => d.online).length : "—"}
        unit="online"
        link="Devices"
        linkTo="/homelab"
        age={age("tailscale")}
        to="/homelab"
      />
      <ServiceRow
        icon="host"
        name="Host daemons"
        status={st("daemons")}
        value={integrations.length ? "" : "—"}
        unit=""
        link="Hosts"
        linkTo="/hosts"
        age={age("daemons")}
        to="/hosts"
      />
    </ul>
  );
}

export function OverviewPage() {
  const q = useOverview();
  const hosts = useHosts();
  const k3s = useK3sData();
  const pve = useProxmoxData();
  const forges = useForgesData();
  const [fixing, setFixing] = useState(false);
  return (
    <>
      <PageHeader title="Fleet overview" />
      <Async q={q} label="Loading overview">
        {(o) => {
          const s = o.summary;
          const worst = (hosts.data?.hosts ?? [])
            .filter((h) => h.diskMaxPercent !== null)
            .toSorted((a, b) => (b.diskMaxPercent ?? 0) - (a.diskMaxPercent ?? 0))[0];
          const usedPct = worst?.diskMaxPercent ?? 0;
          const diskTone = usedPct >= 90 ? "bad" : usedPct >= 80 ? "warn" : "ok";
          const jobs = s.queueRunning + s.queueWaiting;
          const nodes = k3s.data?.nodes;
          const guests = pve.data?.guests.filter((g) => !g.template);
          return (
            <>
              {o.dryRun ? (
                <p className="dryrun-note" role="note">
                  <Icon name="bolt" size={12} /> Dry-run: actions are planned, never sent.
                </p>
              ) : null}
              <DiscoveredStrip />
              <KpiRow label="Fleet summary">
                <Kpi
                  icon="host"
                  label="Hosts"
                  value={s.hostsOnline}
                  unit={`/ ${s.hostsTotal}`}
                  caption="reporting now"
                  to="/hosts"
                  tone={s.hostsOnline < s.hostsTotal ? "warn" : undefined}
                  glyph={
                    <SegMeter
                      lit={s.hostsOnline}
                      total={s.hostsTotal}
                      label={`${s.hostsOnline} of ${s.hostsTotal} hosts reporting`}
                      tone={s.hostsOnline < s.hostsTotal ? "warn" : "ok"}
                    />
                  }
                />
                <Kpi
                  icon="queue"
                  label="Agent jobs"
                  value={s.queueRunning}
                  unit="running"
                  caption={`${s.queueWaiting} queued`}
                  to="/queue"
                  glyph={
                    <SegMeter
                      lit={s.queueRunning}
                      total={Math.max(jobs, 1)}
                      label={`${s.queueRunning} running, ${s.queueWaiting} queued`}
                    />
                  }
                />
                <Kpi
                  icon="disk"
                  label="Worst disk free"
                  value={worst ? `${(100 - usedPct).toFixed(0)}%` : "—"}
                  caption={worst ? `${worst.name}` : "no data"}
                  to="/storage"
                  tone={diskTone === "ok" ? undefined : diskTone}
                  glyph={
                    <Ring
                      fraction={usedPct / 100}
                      tone={diskTone}
                      label={`${usedPct.toFixed(0)} percent used on the fullest disk`}
                    />
                  }
                />
                <Kpi
                  icon="folder"
                  label="Dirty projects"
                  value={s.projectsDirty}
                  unit={`/ ${s.projectsTotal}`}
                  caption="uncommitted work"
                  to="/projects?filter=dirty"
                  glyph={
                    <Ring
                      fraction={s.projectsTotal ? s.projectsDirty / s.projectsTotal : 0}
                      tone={s.projectsDirty ? "warn" : "ok"}
                      label={`${s.projectsDirty} of ${s.projectsTotal} projects dirty`}
                    />
                  }
                />
              </KpiRow>
              <div className="split">
                <FleetChart />
                <section className="side" aria-labelledby="att-t">
                  <div className="hero-head">
                    <h2 id="att-t">Needs attention</h2>
                    <span className="count" aria-label={`${o.attention.length} items`}>
                      {o.attention.length}
                    </span>
                    {fixing || forAgent(o.attention).length > 0 ? (
                      <button
                        type="button"
                        className="btn btn-quiet attn-fix"
                        aria-expanded={fixing}
                        aria-controls="fix-agent"
                        onClick={() => setFixing(!fixing)}
                      >
                        <Icon name="bolt" size={12} /> Fix with agent
                      </button>
                    ) : null}
                  </div>
                  <AttentionList items={o.attention} />
                </section>
              </div>
              {fixing ? <FixWithAgent id="fix-agent" items={o.attention} /> : null}
              <Section title="Recent work">
                <RecentWork limit={8} strip />
              </Section>
              <div className="progress-rows">
                <InlineProgress
                  icon="queue"
                  label="Cluster"
                  fraction={nodes && nodes.length ? nodes.filter((n) => n.ready).length / nodes.length : 0}
                  text={
                    nodes ? `${nodes.filter((n) => n.ready).length} / ${nodes.length} nodes ready` : "Not configured"
                  }
                  to="/cluster"
                  tone={nodes?.some((n) => !n.ready) ? "bad" : "ok"}
                />
                <InlineProgress
                  icon="chip"
                  label="Proxmox"
                  fraction={
                    guests && guests.length ? guests.filter((g) => g.status === "running").length / guests.length : 0
                  }
                  text={
                    guests
                      ? `${guests.filter((g) => g.status === "running").length} / ${guests.length} guests running`
                      : "Not configured"
                  }
                  to="/homelab"
                />
                <InlineProgress
                  icon="ci"
                  label="CI"
                  fraction={
                    forges.data ? 1 - s.failingCi / Math.max(1, forges.data.forges.flatMap((f) => f.repos).length) : 0
                  }
                  text={forges.data ? `${s.failingCi} failing, ${s.openPrs} open PRs` : "Not configured"}
                  to="/dev"
                  tone={s.failingCi ? "bad" : "ok"}
                />
              </div>
              <Section title="Services">
                <Services integrations={o.integrations} />
              </Section>
            </>
          );
        }}
      </Async>
    </>
  );
}
