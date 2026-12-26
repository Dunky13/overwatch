import { useEffect, useId, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { AttentionItem, Overview, Severity } from "@overwatch/protocol";
import { Icon } from "../icons.tsx";
import { gatewayUp, restingNodes, useK3sData, useOpnsenseData, useProxmoxData } from "../integrations.ts";
import { Kpi, KpiRow, Ring, SegMeter } from "../kpi.tsx";
import { plural } from "../format.ts";
import { FIXABLE, FixRow } from "../fixRow.tsx";
import { WhatsGoingOn } from "../goingOn.tsx";
import { useHosts, useOverview } from "../queries.ts";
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

const RANK: Record<Severity, number> = { critical: 0, warn: 1, info: 2 };
const SEV_GLYPH: Record<Severity, string> = { critical: "■", warn: "▲", info: "◆" };
const SOURCE_LABEL: Record<AttentionItem["source"]["type"], string> = {
  host: "Machine",
  project: "Project",
  integration: "Integration",
  thread: "LLM thread",
  job: "Agent job",
  guest: "Guest",
  repo: "Repo",
};
// Server order is kept within a severity (it is already ranked); severity is the primary key.
export const rankAttention = (items: AttentionItem[]): AttentionItem[] =>
  items
    .map((it, i) => ({ it, i }))
    .toSorted((a, b) => RANK[a.it.severity] - RANK[b.it.severity] || a.i - b.i)
    .map((x) => x.it);

// Counted per project where the page behind it does. Loose ends in code, old daemons and silent machines come by the dozen, so each kind is one row that opens the page listing them.
const TOGETHER: Record<string, { title: (items: number, subjects: number) => string; href: string }> = {
  uncommitted: {
    title: (_, n) => `${n} ${n === 1 ? "project has" : "projects have"} uncommitted work older than 3 days`,
    href: "/projects?filter=dirty",
  },
  // Clones on other machines are one project there.
  unpushed: {
    title: (_, n) => `${n} ${n === 1 ? "project has" : "projects have"} branches that were never pushed`,
    href: "/projects?filter=unpushed",
  },
  "no-remote": { title: (n) => `${n} projects have no remote`, href: "/projects?filter=no-remote" },
  "daemon-outdated": { title: (n) => `${n} machines run an old Overwatch daemon`, href: "/hosts" },
  "host-silent": { title: (n) => `${n} machines stopped reporting`, href: "/hosts" },
  "k3s-node-not-ready": { title: (n) => `${n} cluster nodes do not respond`, href: "/cluster" },
  "agent-job-failed": { title: (n) => `${n} agent jobs failed in the last day`, href: "/queue" },
};
const NAMED = 3;
// The project or job a title is about: "app: 2 branch(es) never pushed" -> "app".
const subject = (title: string) =>
  title
    .replace(/^(Agent job failed: |k3s node )/, "")
    .split(/: | \(copy | has no remote| stopped reporting| is not ready/)[0] ?? title;

/** `host`: on the page of one machine, whose rows open the lists narrowed to it. */
export function together(items: AttentionItem[], host?: string): AttentionItem[] {
  return items.flatMap((it) => {
    const row = TOGETHER[it.kind];
    const same = items.filter((i) => i.kind === it.kind);
    if (!row || same.length < 2) return [it];
    if (same[0] !== it) return [];
    const names = [...new Set(same.map((s) => subject(s.title)))];
    const more = names.length - NAMED;
    return [
      {
        ...it,
        id: `all:${it.kind}`,
        severity: rankAttention(same)[0]?.severity ?? it.severity,
        title: row.title(same.length, names.length),
        detail: `${names.slice(0, NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`,
        source: {
          ...it.source,
          href: host ? `${row.href}${row.href.includes("?") ? "&" : "?"}host=${encodeURIComponent(host)}` : row.href,
        },
      },
    ];
  });
}

// Enough to sit beside the fleet chart; the rest is one click away.

// What runs and what just finished stands right under it.
const ATTN_SHOWN = 5;

/** The page of one thing, showing only its own items. */
export type Own = {
  /** Where its address starts: a row that would link back to it is no link. */
  page: string;
  /** A machine groups its loose ends as Home does; a project shows each one. */
  host?: string;
  /** What to do about an item, next to its row. */
  act?: (it: AttentionItem) => ReactNode;
};

// What is wrong and, under it, the detail: a tooltip would hide that from touch screens.
export function AttentionList({ items, action, own }: { items: AttentionItem[]; action?: ReactNode; own?: Own }) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return <Empty title="Nothing needs you right now" />;
  const ranked = rankAttention(own && !own.host ? items : together(items, own?.host));
  // What has its button here is not folded away, however small it is, nor a pairing code, which expires in an hour.
  const rest = ranked
    .slice(ATTN_SHOWN)
    .filter((i) => !FIXABLE.has(i.id) && i.kind !== "pairing-pending" && !own?.act?.(i));
  const notes = rest.filter((i) => i.severity === "info").length;
  const more = [rest.length - notes ? `${rest.length - notes} more` : null, notes ? plural(notes, "note") : null]
    .filter((x) => x !== null)
    .join(" and ");
  return (
    <>
      <ol className="attn-list" aria-label="Items needing attention, most urgent first">
        {(all ? ranked : ranked.filter((i) => !rest.includes(i))).map((it) => {
          // `now` takes the place of the detail while something is being done about it.
          const inner = (now?: ReactNode) => (
            <>
              <span className="attn-sev" aria-hidden="true">
                {SEV_GLYPH[it.severity]}
              </span>
              <span className="sr-only">{SEV_LABEL[it.severity]}</span>
              <span className="attn-text">
                <strong>{it.title}</strong>
                <span className="muted small">
                  <span className="sr-only">{SOURCE_LABEL[it.source.type]}: </span>
                  {now ?? it.detail}
                </span>
              </span>
            </>
          );
          if (FIXABLE.has(it.id))
            return (
              <li key={it.id}>
                <FixRow
                  id={it.id}
                  row={(now, linkOnly) => (
                    <Link to={it.source.href} className={`attn-row sev-${it.severity}`}>
                      {inner(now)}
                      {linkOnly ? <Icon name="chevron" size={12} /> : null}
                    </Link>
                  )}
                />
              </li>
            );
          const act = own?.act?.(it);
          const row =
            own && it.source.href.startsWith(own.page) ? (
              <div className={`attn-row sev-${it.severity}`}>{inner()}</div>
            ) : (
              <Link to={it.source.href} className={`attn-row sev-${it.severity}`}>
                {inner()}
                <Icon name="chevron" size={12} />
              </Link>
            );
          return (
            <li key={it.id}>
              {act ? (
                <div className="fix-row">
                  {row}
                  {act}
                </div>
              ) : (
                row
              )}
            </li>
          );
        })}
      </ol>
      <div className="home-more">
        {rest.length > 0 ? (
          <button type="button" className="linkish attn-more" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show ${more}`}
          </button>
        ) : null}
        {action}
      </div>
    </>
  );
}

// What the owner typed, with the place and picks it was written for, so live updates cannot shift it underneath.
type PromptEdit = { text: string; where: AgentLocation; picks: string };

const MANY = 10;

export function FixWithAgent({
  items,
  id,
  silent = silentHosts(items),
}: {
  items: AttentionItem[];
  id?: string;
  silent?: ReadonlySet<string>;
}) {
  // null follows the live list, so new items are picked; any tick freezes the picks to an explicit set.
  // A long list starts empty: one prompt with a hundred problems helps nobody. Decided once, so live updates never flip it.
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(() =>
    forAgent(items).length > MANY ? new Set() : null,
  );
  const [edit, setEdit] = useState<PromptEdit | null>(null);
  const cmdId = useId();
  const ranked = rankAttention(forAgent(items));
  const chosen = picked ? ranked.filter((it) => picked.has(it.id)) : ranked;
  const picks = chosen.map((it) => it.id).join("\n");
  const where = edit?.where ?? commonLocation(chosen, silent);
  const prompt = edit?.text ?? agentPrompt(chosen, window.location.origin);
  const command = agentCommand(prompt, where.path);
  const toggle = (itemId: string) => {
    const next = new Set(chosen.map((it) => it.id));
    if (next.has(itemId)) next.delete(itemId);
    else next.add(itemId);
    setPicked(next);
  };
  // It opens below the list, which on a phone is off the screen.
  useEffect(() => {
    if (id) document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, [id]);
  return (
    <Section
      id={id}
      title="Fix with agent"
      aside={
        ranked.length > 0 ? (
          <button
            type="button"
            className="linkish fix-link"
            onClick={() => setPicked(new Set(chosen.length === ranked.length ? [] : ranked.map((it) => it.id)))}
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

/** What needs you, with the way to hand it to an agent. */
export function Attention({ items, own, silent }: { items: AttentionItem[]; own?: Own; silent?: ReadonlySet<string> }) {
  const [fixing, setFixing] = useState(false);
  return (
    <section aria-label="Needs attention">
      <AttentionList
        items={items}
        own={own}
        action={
          fixing || forAgent(items).length > 0 ? (
            <button
              type="button"
              className="btn"
              aria-expanded={fixing}
              aria-controls="fix-agent"
              onClick={() => setFixing(!fixing)}
            >
              <Icon name="bolt" size={12} /> Fix with agent
            </button>
          ) : null
        }
      />
      {fixing ? <FixWithAgent id="fix-agent" items={items} silent={silent} /> : null}
    </section>
  );
}

/** The state of everything in one sentence. */
export function headline(items: AttentionItem[]): string {
  const n = (sev: Severity) => items.filter((i) => i.severity === sev).length;
  const urgent = n("critical");
  const look = n("warn");
  if (urgent) return `${plural(urgent, "urgent problem")}${look ? `, ${look} more to look at` : ""}`;
  if (look) return `${plural(look, "thing")} to look at, nothing urgent`;
  return items.length ? "All good, with a few notes" : "All good";
}

// The rest of the picture: one tile per part you have, each opening its page. What has its own row in the list when
// something is up with it (failing CI, uncommitted work, a new machine) has no tile.
function Tiles({ o }: { o: Overview }) {
  const s = o.summary;
  const pve = useProxmoxData();
  const opn = useOpnsenseData();
  const k3s = useK3sData();
  const worst = s.fullestDisk;
  const used = worst?.percent ?? 0;
  // Machines that were switched off on purpose are not missing.
  const awake = s.hostsTotal - s.hostsAsleep;
  const diskTone = used > 95 ? "bad" : used > 85 ? "warn" : "ok";
  const guests = pve.data?.guests.filter((g) => !g.template);
  const running = guests?.filter((g) => g.status === "running").length ?? 0;
  const gw = opn.data?.gateways[0];
  const nodes = k3s.data?.nodes;
  // The last good reading stays while a source cannot be reached; the number must not pass for current.
  const old = (name: string, i: { status: { status: string } | null }) =>
    i.status?.status === "error" ? `${name} unreachable, last reading` : null;
  const pveOld = old("Proxmox", pve);
  const opnOld = old("OPNsense", opn);
  const k3sOld = old("Cluster", k3s);
  const ready = nodes?.filter((n) => n.ready).length ?? 0;
  const resting = restingNodes(nodes ?? [], useHosts().data?.hosts ?? []).size;
  const expected = (nodes?.length ?? 0) - resting;
  return (
    <KpiRow label="Everything else">
      <Kpi
        icon="host"
        label="Machines online"
        value={s.hostsOnline}
        unit={`/ ${awake}`}
        caption={s.hostsAsleep > 0 ? `${s.hostsAsleep} switched off on purpose` : undefined}
        to="/hosts"
        tone={s.hostsOnline < awake ? "warn" : undefined}
        glyph={
          <SegMeter
            lit={s.hostsOnline}
            total={awake}
            label={`${s.hostsOnline} of ${awake} machines online`}
            tone={s.hostsOnline < awake ? "warn" : "ok"}
          />
        }
      />
      {guests ? (
        <Kpi
          icon="chip"
          label="Containers running"
          value={running}
          unit={`/ ${guests.length}`}
          caption={pveOld ?? undefined}
          tone={pveOld ? "warn" : undefined}
          to="/homelab"
          glyph={
            <Ring fraction={running / Math.max(1, guests.length)} label={`${running} of ${guests.length} running`} />
          }
        />
      ) : null}
      <Kpi
        icon="disk"
        label="Fullest disk"
        value={worst ? `${used.toFixed(0)}%` : "—"}
        unit={worst ? "used" : undefined}
        caption={worst?.name ?? "no data"}
        to="/storage"
        tone={diskTone === "ok" ? undefined : diskTone}
        glyph={<Ring fraction={used / 100} tone={diskTone} label={`${used.toFixed(0)} percent used`} />}
      />
      {gw ? (
        <Kpi
          icon="globe"
          label="Internet"
          value={gw.delayMs === null ? "—" : gw.delayMs.toFixed(1)}
          unit="ms"
          caption={[gatewayUp(gw.status) && opnOld ? null : gw.status, opnOld].filter(Boolean).join(", ")}
          tone={gatewayUp(gw.status) ? (opnOld ? "warn" : undefined) : "bad"}
          to="/homelab#network"
        />
      ) : null}
      {nodes ? (
        <Kpi
          icon="queue"
          label="Cluster nodes ready"
          value={ready}
          unit={`/ ${expected}`}
          to="/cluster"
          caption={k3sOld ?? (resting > 0 ? `${resting} switched off on purpose` : undefined)}
          tone={ready < expected ? "bad" : k3sOld ? "warn" : undefined}
          glyph={
            <SegMeter
              lit={ready}
              total={expected}
              label={`${ready} of ${expected} nodes ready`}
              tone={ready < expected ? "bad" : "ok"}
            />
          }
        />
      ) : null}
      <Kpi
        icon="queue"
        label="Agent jobs"
        value={s.queueRunning}
        unit="running"
        caption={`${s.queueWaiting} waiting`}
        to="/queue"
      />
    </KpiRow>
  );
}

export function OverviewPage() {
  const q = useOverview();
  return (
    <Async q={q} label="Loading overview">
      {(o) => (
        <>
          <PageHeader title={headline(together(o.attention))} />
          {o.dryRun ? (
            <p className="dryrun-note" role="note">
              <Icon name="bolt" size={12} /> Practice mode (dry-run): actions show what they would do, nothing is
              changed.
            </p>
          ) : null}
          <div className="home">
            <div>
              <Attention items={o.attention} />
              <WhatsGoingOn />
            </div>
            <section aria-label="Everything else" className="home-tiles">
              <Tiles o={o} />
            </section>
          </div>
        </>
      )}
    </Async>
  );
}
