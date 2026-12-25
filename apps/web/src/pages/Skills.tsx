import { Kpi, KpiRow } from "../kpi.tsx";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { z } from "zod";
import type { SkillList, SkillState, SkillView } from "@overwatch/protocol";
import { shortPath } from "../format.ts";
import { HostLink, OnlyHost } from "../links.tsx";
import { useSkills } from "../queries.ts";
import { Async, Badge, Empty, PageHeader, Section } from "../ui.tsx";

type Skill = z.infer<typeof SkillView>;
const SCOPE_LABEL: Record<Skill["scope"], string> = {
  claude: "Claude",
  agents: "Agents",
  codex: "Codex",
  plugin: "Plugins",
  project: "Project",
};

// Where a skill counts as living when it is found in several places: a real folder beats a link to it.
const SCOPE_ORDER: Skill["scope"][] = ["agents", "claude", "codex", "plugin", "project"];

/** One entry per skill name and host, with every location it is found at (copies and links). */
export type SkillEntry = { key: string; main: Skill; locations: Skill[]; copies: number };
export function bySkill(skills: Skill[]): SkillEntry[] {
  return [...Map.groupBy(skills, (s) => `${s.hostId}\0${s.name}`)].flatMap(([key, list]) => {
    const locations = list.toSorted(
      (a, b) =>
        Number(a.path !== a.realPath) - Number(b.path !== b.realPath) ||
        SCOPE_ORDER.indexOf(a.scope) - SCOPE_ORDER.indexOf(b.scope) ||
        a.path.localeCompare(b.path),
    );
    const main = locations[0];
    return main ? [{ key, main, locations, copies: new Set(list.map((s) => s.realPath)).size }] : [];
  });
}

type Usage = { last30d: number; lastUsed: string | null };
/** Usage of an entry: calls by its bare name, or as `<plugin>:name` for its plugin locations. */
export function usageOf(e: SkillEntry, usage: z.infer<typeof SkillList>["usage"]): Usage {
  const names = new Set(e.locations.map((l) => (l.plugin ? `${l.plugin.split("@")[0] ?? ""}:${l.name}` : l.name)));
  const rows = usage.filter((u) => u.hostId === e.main.hostId && names.has(u.skill));
  return {
    last30d: rows.reduce((a, u) => a + u.last30d, 0),
    lastUsed: rows.reduce<string | null>((a, u) => (u.lastUsed && (!a || u.lastUsed > a) ? u.lastUsed : a), null),
  };
}

const STATE_LABEL: Record<z.infer<typeof SkillState>, string> = {
  on: "On",
  "name-only": "Name only",
  "user-invocable-only": "User-only",
  off: "Off",
};
const isState = (v: string): v is z.infer<typeof SkillState> => v in STATE_LABEL;
const planLink = (input: Record<string, string>) =>
  `/actions?${new URLSearchParams({ action: "skills.set-state", ...input })}`;

// Picks a state, then opens a plan (confirm, then execute) for the daemon to change Claude Code's settings.
// Choosing does not navigate: arrow keys fire change events on a closed select in some browsers.
function SkillControl({ e }: { e: SkillEntry }) {
  const current = e.locations.find((l) => l.state)?.state;
  const [picked, setPicked] = useState(current);
  const s = e.main;
  if (current && picked)
    return (
      <span className="btn-row">
        <label className="field-inline">
          <span className="sr-only">{`State of ${s.name} on ${s.hostName}`}</span>
          <select value={picked} onChange={(ev) => isState(ev.target.value) && setPicked(ev.target.value)}>
            {Object.entries(STATE_LABEL).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        {picked !== current ? (
          <Link className="btn" to={planLink({ target: "skill", host: s.hostId, skill: s.name, state: picked })}>
            Plan change
          </Link>
        ) : null}
      </span>
    );
  if (s.plugin && s.pluginEnabled !== undefined)
    return (
      <Link
        className="btn"
        to={planLink({ target: "plugin", host: s.hostId, plugin: s.plugin, enabled: String(!s.pluginEnabled) })}
        aria-label={`${s.pluginEnabled ? "Disable" : "Enable"} plugin ${s.plugin} on ${s.hostName}`}
      >
        {s.pluginEnabled ? "Plugin on · Disable" : "Plugin off · Enable"}
      </Link>
    );
  return null;
}

export function SkillsPage() {
  const q = useSkills();
  const [term, setTerm] = useState("");
  const [onlyDup, setOnlyDup] = useState(false);
  const [onlyUnused, setOnlyUnused] = useState(false);
  const [sort, setSort] = useState<"name" | "used">("name");
  const host = useSearchParams()[0].get("host");
  const skills = useMemo(
    () => (q.data?.skills ?? []).filter((s) => host === null || s.hostId === host),
    [q.data, host],
  );
  const entries = useMemo(() => bySkill(skills), [skills]);
  const doubles = entries.filter((e) => e.copies > 1).length;
  const usage = useMemo(() => new Map(entries.map((e) => [e.key, usageOf(e, q.data?.usage ?? [])])), [entries, q.data]);
  const uses = (e: SkillEntry) => usage.get(e.key) ?? { last30d: 0, lastUsed: null };
  const groups = useMemo(() => {
    const t = term.trim().toLowerCase();
    const m = new Map<Skill["scope"], SkillEntry[]>();
    for (const e of entries) {
      if (onlyDup && e.copies < 2) continue;
      if (onlyUnused && uses(e).lastUsed !== null) continue;
      const text = [e.main.name, e.main.description ?? "", ...e.locations.map((l) => l.path)].join(" ");
      if (t && !text.toLowerCase().includes(t)) continue;
      m.set(e.main.scope, [...(m.get(e.main.scope) ?? []), e]);
    }
    const order = (l: SkillEntry[]) => (sort === "used" ? l.toSorted((a, b) => uses(b).last30d - uses(a).last30d) : l);
    return [...m]
      .toSorted((a, b) => SCOPE_ORDER.indexOf(a[0]) - SCOPE_ORDER.indexOf(b[0]))
      .map(([scope, l]) => [scope, order(l)] as const);
    // uses() reads `usage`, which changes with entries and q.data
  }, [entries, term, onlyDup, onlyUnused, sort, usage]);
  return (
    <>
      <PageHeader
        title="Skills"
        lede="Each skill once, under the ecosystem that holds its real folder, with every place it is linked from. Duplicates are separate copies of one name on a machine."
      />
      <OnlyHost id={host} all="/skills" />
      <Async q={q} label="Loading skills">
        {() => (
          <>
            <KpiRow label="Skills summary">
              <Kpi icon="skill" label="Skills" value={entries.length} caption="by name, per machine" />
              <Kpi
                icon="list"
                label="Folders"
                value={new Set(skills.map((s) => `${s.hostId}:${s.realPath}`)).size}
                caption="real skill folders"
              />
              <Kpi
                icon="alert"
                label="Duplicates"
                pressed={onlyDup}
                onPress={() => setOnlyDup(!onlyDup)}
                value={doubles}
                caption="same name, different path"
                tone={doubles ? "warn" : undefined}
              />
            </KpiRow>
            <section className="hero" aria-labelledby="sk-t">
              <div className="hero-head">
                <h2 id="sk-t">By ecosystem</h2>
              </div>
              <ul className="share-bars">
                {[...Map.groupBy(skills, (s) => s.scope)]
                  .toSorted((a, b) => b[1].length - a[1].length)
                  .map(([scope, list]) => (
                    <li key={scope}>
                      <span>{SCOPE_LABEL[scope]}</span>
                      <span className="share-track" role="img" aria-label={`${list.length} skills`}>
                        <span style={{ width: `${(list.length / Math.max(1, skills.length)) * 100}%` }} />
                      </span>
                      <b className="mono small">{list.length}</b>
                    </li>
                  ))}
              </ul>
            </section>
            <div className="filters">
              <label className="field">
                <span>Search</span>
                <input
                  type="search"
                  value={term}
                  onChange={(e) => setTerm(e.target.value)}
                  placeholder="Name, description, path"
                />
              </label>
              <label className="check">
                <input type="checkbox" checked={onlyDup} onChange={(e) => setOnlyDup(e.target.checked)} /> Only
                duplicates ({doubles})
              </label>
              <label className="check">
                <input type="checkbox" checked={onlyUnused} onChange={(e) => setOnlyUnused(e.target.checked)} /> Unused
                ({entries.filter((e) => uses(e).lastUsed === null).length})
              </label>
              <label className="field">
                <span>Sort</span>
                <select value={sort} onChange={(e) => setSort(e.target.value === "used" ? "used" : "name")}>
                  <option value="name">Name</option>
                  <option value="used">Most used</option>
                </select>
              </label>
            </div>
            {skills.length === 0 ? (
              <Empty title="No skills reported">Enable the skills collector in overwatchd.</Empty>
            ) : groups.length === 0 ? (
              <Empty title="No skills match" />
            ) : (
              groups.map(([scope, list]) => (
                <Section key={scope} title={`${SCOPE_LABEL[scope]} (${list.length})`}>
                  <table className="rtable skills-table">
                    <thead>
                      <tr>
                        <th scope="col">Skill</th>
                        <th scope="col">Description</th>
                        <th scope="col">Location</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map((entry) => {
                        const { key, main: s, locations, copies } = entry;
                        return (
                          <tr key={key} className={copies > 1 ? "row-dup" : undefined}>
                            <th scope="row" data-label="Skill">
                              {s.name} {copies > 1 ? <Badge tone="warn">{`${copies} copies`}</Badge> : null}
                              <span className="muted small block">
                                <HostLink name={s.hostName}>{s.hostName}</HostLink>
                              </span>
                              <span className="small block">
                                {(() => {
                                  const u = uses(entry);
                                  return u.lastUsed === null ? (
                                    <span className="muted">Not used in 35 days</span>
                                  ) : (
                                    <>
                                      <b>{u.last30d}</b> {u.last30d === 1 ? "use" : "uses"} in 30 days
                                      <span className="muted">{`, last ${u.lastUsed}`}</span>
                                    </>
                                  );
                                })()}
                              </span>
                              <SkillControl key={entry.locations.find((l) => l.state)?.state ?? ""} e={entry} />
                            </th>
                            <td data-label="Description">
                              <span className="clamp">
                                {s.description ?? <span className="muted">no description</span>}
                              </span>
                            </td>
                            <td data-label="Location" className="mono small">
                              <ul className="plain-list">
                                {locations.map((l) => (
                                  <li key={l.path} title={l.realPath}>
                                    <span className="muted">{SCOPE_LABEL[l.scope]}</span> {shortPath(l.path, 3)}
                                    {l.realPath !== l.path ? <span className="muted"> (link)</span> : null}
                                  </li>
                                ))}
                              </ul>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </Section>
              ))
            )}
          </>
        )}
      </Async>
    </>
  );
}
