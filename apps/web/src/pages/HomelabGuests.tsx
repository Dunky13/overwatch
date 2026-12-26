import { useState } from "react";
import type { z } from "zod";
import type { HomelabView, OpnsenseSnapshot } from "@overwatch/protocol";
import { ContainerRow, DoButton } from "../containerRow.tsx";
import { type ContainerInfo, toneOf } from "../containers.ts";
import { ratioPercent } from "../format.ts";
import { Empty, Section } from "../ui.tsx";
import { MeterCell } from "./Hosts.tsx";
import { addressOf } from "./HomelabGuest.tsx";

function Row({ c, ip }: { c: ContainerInfo; ip: string | null }) {
  const { g, needs, facts } = c;
  const todo = needs.find((n) => n.fix);
  return (
    <ContainerRow
      vmid={g.vmid}
      name={g.name}
      guest={g}
      ip={ip}
      tone={toneOf(c)}
      // What needs you is what the row is about; the rest is on its page.
      lines={needs.length > 0 ? needs.map((n) => n.text) : facts.length > 0 ? [facts.join(", ")] : []}
    >
      {todo?.fix ? (
        <DoButton fix={todo.fix} name={g.name} primary={todo.tone !== "info"} />
      ) : needs.length === 0 && g.status === "running" ? (
        <span className="row-bars">
          <MeterCell name="CPU" value={g.cpu * 100} label={`${g.name} CPU`} />
          {g.maxmem > 0 ? (
            <MeterCell name="Mem" value={ratioPercent(g.mem, g.maxmem)} label={`${g.name} memory`} />
          ) : null}
        </span>
      ) : null}
    </ContainerRow>
  );
}

/** Every container and VM once, with all there is to say about it: first what needs you, then the rest. */
export function GuestList({
  list,
  opn,
  lab,
  onlyNeeds = false,
  complete,
}: {
  list: ContainerInfo[];
  opn: z.infer<typeof OpnsenseSnapshot> | null;
  lab: HomelabView | undefined;
  onlyNeeds?: boolean;
  /** Everything could be read, so what has no problem may be called fine. */
  complete: boolean;
}) {
  const [query, setQuery] = useState("");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = list
    .map((c) => ({ c, ip: addressOf(c.g, opn, lab) }))
    .filter(({ c, ip }) => {
      const { g } = c;
      const vlan = g.config?.vlan ? `vlan ${g.config.vlan}` : "";
      const text = [g.name, g.vmid, g.node, g.type, g.status, ip ?? "", vlan, ...g.tags].join(" ").toLowerCase();
      return words.every((w) => text.includes(w));
    });
  const needs = rows.filter(({ c }) => c.needs.length > 0);
  const rest = rows.filter(({ c }) => c.needs.length === 0);
  const sure = complete && list.every((c) => c.needs.length > 0 || !c.unsure);
  const nothing = query
    ? onlyNeeds && rest.length > 0
      ? `${rest.length === 1 ? rest[0]?.c.g.name : `${rest.length} containers that match`} ${rest.length === 1 ? "does" : "do"} not need you`
      : `Nothing matches "${query}"`
    : sure
      ? "Nothing needs you"
      : "No problem found, but not everything is checked";
  if (list.length === 0) return <Empty title="No containers yet" />;
  return (
    <>
      <div className="list-tools">
        <input
          type="search"
          aria-label="Find a container"
          placeholder="Find by name, ID, IP or machine"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="muted small" role="status">
          {query
            ? `${onlyNeeds ? needs.length : rows.length} of ${onlyNeeds ? list.filter((c) => c.needs.length > 0).length : list.length}`
            : `${list.filter((c) => c.g.status === "running").length} of ${list.length} running`}
        </span>
      </div>
      {needs.length === 0 && (onlyNeeds || rest.length === 0) ? <Empty title={nothing} /> : null}
      {[
        { title: "Needs you", part: needs },
        {
          title: "No problem found, but not everything is checked",
          part: onlyNeeds ? [] : rest.filter(({ c }) => c.unsure || !complete),
        },
        { title: "Fine", part: onlyNeeds ? [] : rest.filter(({ c }) => !c.unsure && complete) },
      ].map(({ title, part }) =>
        part.length > 0 ? (
          <Section key={title} title={title}>
            <ul className="rows" aria-label={title}>
              {part.map(({ c, ip }) => (
                <Row key={c.g.vmid} c={c} ip={ip} />
              ))}
            </ul>
          </Section>
        ) : null,
      )}
    </>
  );
}
