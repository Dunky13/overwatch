import { useState } from "react";
import { Link } from "react-router";
import { HostLink } from "../links.tsx";
import {
  type AlignFix,
  alignFixKey,
  type AlignGuest,
  type AlignmentView,
  type AlignProblem,
} from "@overwatch/protocol";
import { PlanButton } from "../planButton.tsx";
import { RowMenu } from "../rowMenu.tsx";
import { Badge, Empty, Section } from "../ui.tsx";

const FIX_LABEL: Record<AlignFix["kind"], string> = {
  "add-reservation": "Add a reservation",
  "rename-reservation": "Rename the reservation",
  "delete-reservation": "Delete the reservation",
  "set-network": "Correct the network",
  "route-off": "Switch the route off",
  "route-on": "Switch the route on",
  "delete-route": "Delete the route",
  "delete-hostname": "Delete the hostname",
  apply: "Apply again",
};

type Pick = { chosen: (p: AlignProblem) => boolean; choose: (fix: AlignFix, on: boolean) => void };

function Problem({ p, about, pick }: { p: AlignProblem; about: string; pick: Pick }) {
  const { fix } = p;
  return (
    <div>
      {fix ? (
        <label className="check">
          <input type="checkbox" checked={pick.chosen(p)} onChange={(e) => pick.choose(fix, e.target.checked)} />
          <span>
            <strong>{p.title}</strong>
            <span className="sr-only">, {about}</span>
          </span>
        </label>
      ) : (
        <strong>{p.title}</strong>
      )}
      <span className="muted small block">{p.detail}</span>
      {fix ? (
        <span className="small block">
          {FIX_LABEL[fix.kind]}
          {p.effect === "restart" ? " (restarts the container if it runs)" : ""}
        </span>
      ) : null}
    </div>
  );
}

function Guests({ list, pick, label }: { list: AlignGuest[]; pick: Pick; label: string }) {
  return (
    <table className="rtable" aria-label={label}>
      <thead>
        <tr>
          <th scope="col">Container</th>
          <th scope="col">Address</th>
          <th scope="col">Routes</th>
          <th scope="col">To fix</th>
          <th scope="col">Actions</th>
        </tr>
      </thead>
      <tbody>
        {list.map((g) => {
          // A route Overwatch cannot switch has no button: its own, or one whose hostname is off as a whole.
          const switchable = g.routes.filter((r) => !r.own && r.siteOn);
          return (
            <tr key={g.vmid}>
              <th scope="row" data-label="Container">
                <Link to={`/homelab/guests/${g.vmid}`}>{g.name}</Link>{" "}
                <Badge tone={g.status === "running" ? "ok" : "muted"}>{g.status}</Badge>
                <span className="muted small block">
                  {g.vmid} on <HostLink name={g.node}>{g.node}</HostLink>
                </span>
              </th>
              <td data-label="Address">
                <div>
                  <span className="mono">{g.ip ?? "none"}</span>
                  <span className="muted small mono block">{g.mac ?? "no MAC"}</span>
                </div>
              </td>
              <td data-label="Routes">
                <div>
                  {g.routes.length === 0 ? <span className="muted">none</span> : null}
                  {g.routes.map((r) => (
                    <span key={r.uuid} className="block">
                      {r.fqdn} <span className="muted small mono">{r.port ? `:${r.port}` : ""}</span>{" "}
                      <Badge tone={r.live ? "ok" : "muted"}>
                        {r.live ? "on" : r.held ? "off until it runs" : "off"}
                      </Badge>
                    </span>
                  ))}
                </div>
              </td>
              <td data-label="To fix">
                <div>
                  {g.problems.length === 0 ? <span className="muted">nothing</span> : null}
                  {g.problems.map((p) => (
                    <Problem
                      key={p.fix ? alignFixKey(p.fix) : `${p.title}:${p.detail}`}
                      p={p}
                      about={g.name}
                      pick={pick}
                    />
                  ))}
                </div>
              </td>
              <td data-label={switchable.length > 0 ? "Actions" : undefined}>
                {switchable.length > 0 ? (
                  <RowMenu label={`Actions for ${g.name}`}>
                    {switchable.map((r) => (
                      <li key={r.uuid}>
                        <PlanButton
                          className="menu-item"
                          actionId="homelab.align"
                          input={{ fixes: [{ kind: r.on ? "route-off" : "route-on", uuid: r.uuid }] }}
                        >
                          Switch {r.on ? "off" : "on"} {r.fqdn}
                          {r.port ? `:${r.port}` : ""}
                        </PlanButton>
                      </li>
                    ))}
                  </RowMenu>
                ) : null}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function AlignmentTab({ view }: { view: AlignmentView }) {
  // Only what the owner changed; the rest follows the data as it refreshes.
  const [choice, setChoice] = useState<ReadonlyMap<string, boolean>>(new Map());
  const pick: Pick = {
    chosen: (p) => p.fix !== null && (choice.get(alignFixKey(p.fix)) ?? p.effect === "none"),
    choose: (fix, on) => setChoice(new Map(choice).set(alignFixKey(fix), on)),
  };
  const problems = [...view.guests.flatMap((g) => g.problems), ...view.leftovers.map((l) => l.problem)];
  const fixes = problems.flatMap((p) => (p.fix && pick.chosen(p) ? [p.fix] : []));
  const off = view.guests.filter((g) => g.problems.length > 0);
  const fine = view.guests.filter((g) => g.problems.length === 0);
  return (
    <>
      {view.unapplied.map((u) => (
        <div key={u.service} className="banner banner-warn">
          <strong>{u.service === "kea" ? "DHCP" : "Caddy"} changes may be saved but not applied.</strong> They come from{" "}
          <Link to={`/actions?plan=${u.planId}`}>{u.title}</Link>.{" "}
          <PlanButton actionId="homelab.align" input={{ fixes: [{ kind: "apply", service: u.service }] }}>
            Apply {u.service === "kea" ? "DHCP" : "Caddy"}
          </PlanButton>
        </div>
      ))}
      {view.notChecked.length > 0 ? (
        <p className="banner banner-warn" role="note">
          <strong>Not checked:</strong> {view.notChecked.join("; ")}.
        </p>
      ) : null}
      <p className="muted">
        The container leads: its ID gives the address, and the DHCP reservation follows its name. Public hostnames are
        yours to choose.{" "}
        {view.following
          ? "A route goes off when its container has been stopped for 15 minutes, or right after you stop it here, and on again when it runs."
          : "Routes do not follow their containers while dry-run is on."}
        {problems.length > 0
          ? " You see every step before anything changes, and deletions and restarts are never selected for you."
          : ""}
      </p>
      {problems.length > 0 ? (
        <div className="list-tools">
          <PlanButton
            className="btn btn-primary"
            actionId="homelab.align"
            input={{ fixes }}
            disabled={fixes.length === 0}
          >
            Align {fixes.length} selected
          </PlanButton>
        </div>
      ) : null}
      {off.length > 0 ? (
        <Section title={`Containers to align (${off.length})`}>
          <Guests list={off} pick={pick} label="Containers to align" />
        </Section>
      ) : view.notChecked.length === 0 ? (
        <Empty title="Every container matches its reservation and routes" />
      ) : null}
      {view.leftovers.length > 0 ? (
        <Section title={`Without a container (${view.leftovers.length})`}>
          <ul className="rows">
            {view.leftovers.map((l) => (
              <li
                key={`${l.what}:${l.name}:${l.problem.fix ? alignFixKey(l.problem.fix) : l.problem.title}`}
                className="row"
              >
                <span className="row-main">
                  <span>
                    <strong>{l.name}</strong> <span className="chip">{l.what}</span>
                  </span>
                  <Problem p={l.problem} about={l.name} pick={pick} />
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {fine.length > 0 ? (
        <Section title={`In order (${fine.length})`}>
          <Guests list={fine} pick={pick} label="Containers in order" />
        </Section>
      ) : null}
    </>
  );
}
