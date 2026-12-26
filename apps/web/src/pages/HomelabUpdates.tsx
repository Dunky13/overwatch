import { useState } from "react";
import { Link } from "react-router";
import type { GuestUpdateView, HomelabView, Plan } from "@overwatch/protocol";
import { relTime } from "../format.ts";
import { HostLink } from "../links.tsx";
import { needsLook, oldCheck, staleLists, updateSummary } from "../guestUpdates.ts";
import { notDoneSince } from "../fixRow.tsx";
import { PlanButton } from "../planButton.tsx";
import { usePlans } from "../queries.ts";
import { OldDaemon } from "./Hosts.tsx";
import { Badge, Empty, ExtLink, Section, Time } from "../ui.tsx";

function AppVersion({ u }: { u: GuestUpdateView }) {
  if (!u.app) return null;
  return (
    <span className="small">
      <span className="muted">{u.app.slug}</span> <span className="mono">{u.app.version ?? "version unknown"}</span>
      {u.appUpdate && u.latest ? (
        <>
          {" → "}
          <ExtLink href={u.latest.url}>
            <span className="mono">{u.latest.version}</span> release notes
          </ExtLink>
        </>
      ) : null}
    </span>
  );
}

/** Container updates that run now, or went wrong today and were not done since: a run goes on after its page is closed. */
function Runs() {
  const runs = (usePlans().data?.plans ?? []).filter((p) => p.actionId === "guest.update");
  const failed = notDoneSince(runs);
  return runs
    .filter((p) => (p.status === "executing" && !p.execution?.dryRun) || failed.includes(p))
    .map((p) => <Run key={p.id} plan={p} />);
}

function Run({ plan }: { plan: Plan }) {
  const e = plan.execution;
  if (!e) return null;
  return (
    <div className={`banner banner-act ${e.finishedAt ? "banner-bad" : "banner-info"}`} role="note">
      <span>
        <strong>{e.finishedAt ? "An update went wrong." : "An update is running."}</strong> {plan.title}
        {e.finishedAt ? (
          <>
            , <Time iso={e.finishedAt} />
          </>
        ) : null}
      </span>
      <Link to={`/actions?plan=${plan.id}`}>{e.finishedAt ? "See why" : "See progress"}</Link>
    </div>
  );
}

export function UpdatesTab({ updates }: { updates: HomelabView["updates"] }) {
  // Nothing starts ticked: updating one container must not take the others along.
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const { guests, unchecked } = updates;
  const listed = guests
    .filter(needsLook)
    .toSorted((a, b) => (b.os?.security ?? 0) - (a.os?.security ?? 0) || a.vmid - b.vmid);
  const current = guests.filter((u) => !listed.includes(u));
  const packages = listed.filter((u) => u.os && (u.os.pending > 0 || staleLists(u)));
  const apps = listed.filter((u) => u.appUpdate);
  const chosen = (list: GuestUpdateView[]) => list.filter((u) => picked.has(u.vmid)).map((u) => u.vmid);
  const osIds = chosen(packages);
  const appIds = chosen(apps);
  const toggle = (vmid: number) => {
    const next = new Set(picked);
    if (!next.delete(vmid)) next.add(vmid);
    setPicked(next);
  };
  const updatable = listed.filter((u) => packages.includes(u) || apps.includes(u));
  const all = updatable.length > 0 && updatable.every((u) => picked.has(u.vmid));
  return (
    <>
      <Runs />
      {unchecked.map((n) => (
        <div key={n.node} className="banner banner-warn banner-act" role="note">
          <span>
            <strong>
              {n.guests} {n.guests === 1 ? "container" : "containers"} on {n.node} not checked.
            </strong>{" "}
            {n.reason}
          </span>
          {n.oldDaemon ? <OldDaemon id={n.oldDaemon} /> : <Link to="/hosts">Machines</Link>}
        </div>
      ))}
      {guests.length === 0 ? (
        <Empty title="No container has been checked yet">
          The Overwatch daemon on each Proxmox node checks its running containers once an hour.
        </Empty>
      ) : (
        <Section
          title="Waiting"
          aside={
            <span className="muted small">
              Checked <Time iso={guests.map((u) => u.checkedAt).toSorted()[0]} />
            </span>
          }
        >
          {listed.length === 0 ? (
            <Empty title="Everything checked is up to date" />
          ) : (
            <>
              {updatable.length > 1 ? (
                <label className="check">
                  <input
                    type="checkbox"
                    checked={all}
                    onChange={() => setPicked(all ? new Set() : new Set(updatable.map((u) => u.vmid)))}
                  />
                  Select all {updatable.length}
                </label>
              ) : null}
              <ul className="rows">
                {listed.map((u) => (
                  <li key={u.vmid} className="row update-row">
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={picked.has(u.vmid) && updatable.includes(u)}
                        disabled={!updatable.includes(u)}
                        onChange={() => toggle(u.vmid)}
                      />
                      <span className="row-main">
                        <Link className="name-link" to={`/homelab/guests/${u.vmid}`}>
                          <strong>{u.name}</strong>
                        </Link>
                        <span className="muted small">
                          LXC {u.vmid} · <HostLink name={u.node}>{u.node}</HostLink>
                        </span>
                      </span>
                    </label>
                    <span className="update-what">
                      {u.error ? <Badge tone="warn">Could not check: {u.error}</Badge> : null}
                      {updateSummary(u) ? (
                        <Badge tone={u.os?.security ? "warn" : "info"}>{updateSummary(u)}</Badge>
                      ) : null}
                      <AppVersion u={u} />
                      {oldCheck(u) ? (
                        <span className="muted small">
                          Last checked {relTime(u.checkedAt)}: the daemon on {u.node} stopped checking
                        </span>
                      ) : null}
                      {staleLists(u) ? (
                        <span className="muted small">
                          Package lists {u.os?.listsAt ? `last refreshed ${relTime(u.os.listsAt)}` : "never refreshed"},
                          so more may be waiting
                        </span>
                      ) : null}
                      {u.os?.rebootRequired ? <span className="muted small">Restart needed</span> : null}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="btn-row update-actions">
                {packages.length > 0 ? (
                  <PlanButton
                    className="btn btn-primary"
                    actionId="guest.update"
                    input={{ vmids: osIds, scope: "os" }}
                    disabled={osIds.length === 0}
                  >
                    {osIds.length ? `Update packages in ${osIds.length}` : "Update packages"}
                  </PlanButton>
                ) : null}
                {apps.length > 0 ? (
                  <PlanButton
                    className={packages.length > 0 ? "btn" : "btn btn-primary"}
                    actionId="guest.update"
                    input={{ vmids: appIds, scope: "app" }}
                    disabled={appIds.length === 0}
                  >
                    {appIds.length ? `Update ${appIds.length} ${appIds.length === 1 ? "app" : "apps"}` : "Update apps"}
                  </PlanButton>
                ) : null}
              </div>
              <p className="muted small">
                {picked.size === 0 ? "Tick the containers to update. " : ""}Packages are the container's system updates;
                an app update installs a new version of the app itself. You see the plan first, each container gets a
                snapshot, and one that fails does not stop the others.
              </p>
            </>
          )}
        </Section>
      )}
      {current.length > 0 ? (
        <details className="drill">
          <summary>Nothing waiting ({current.length})</summary>
          <ul className="rows">
            {current.map((u) => (
              <li key={u.vmid} className="row update-row">
                <span className="row-main">
                  <Link className="row-open" to={`/homelab/guests/${u.vmid}`}>
                    <strong>{u.name}</strong>
                  </Link>
                  <span className="muted small">
                    LXC {u.vmid} · <HostLink name={u.node}>{u.node}</HostLink>
                  </span>
                </span>
                <span className="update-what">
                  <AppVersion u={u} />
                  {u.os ? null : <span className="muted small">Its packages cannot be read</span>}
                  {u.app && !u.latest ? (
                    <span className="muted small">
                      {u.app.repo ? "Latest version not known yet" : "Latest version not tracked"}
                    </span>
                  ) : null}
                  {u.os?.rebootRequired ? <span className="muted small">Restart needed</span> : null}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}
