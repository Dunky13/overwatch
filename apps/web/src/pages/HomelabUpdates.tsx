import { useState } from "react";
import { Link } from "react-router";
import type { GuestUpdateView, HomelabView } from "@overwatch/protocol";
import { relTime } from "../format.ts";
import { needsLook, oldCheck, staleLists, updateSummary } from "../guestUpdates.ts";
import { LAST_RUN_MS, lastRun } from "../fixRow.tsx";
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

/** The newest container update, while it runs or when it went wrong: a run goes on after its page is closed. */
function LastRun() {
  const last = lastRun(usePlans().data?.plans ?? [], (p) => p.actionId === "guest.update");
  const e = last?.execution;
  if (!last || !e || e.status === "succeeded" || (e.finishedAt && Date.now() - Date.parse(e.finishedAt) > LAST_RUN_MS))
    return null;
  return (
    <div className={`banner banner-act ${e.finishedAt ? "banner-bad" : "banner-info"}`} role="note">
      <span>
        <strong>{e.finishedAt ? "The last update stopped." : "An update is running."}</strong> {last.title}
        {e.finishedAt ? (
          <>
            , <Time iso={e.finishedAt} />
          </>
        ) : null}
      </span>
      <Link to={`/actions?plan=${last.id}`}>{e.finishedAt ? "See why" : "See progress"}</Link>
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
      <LastRun />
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
                        <strong>{u.name}</strong>
                        <span className="muted small">
                          LXC {u.vmid} · {u.node}
                        </span>
                      </span>
                    </label>
                    <span className="update-what">
                      {u.error ? <Badge tone="bad">Could not check: {u.error}</Badge> : null}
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
                <PlanButton
                  className="btn btn-primary"
                  actionId="guest.update"
                  input={{ vmids: osIds, scope: "os" }}
                  disabled={osIds.length === 0}
                >
                  {osIds.length ? `Update packages in ${osIds.length}` : "Update packages"}
                </PlanButton>
                {apps.length > 0 ? (
                  <PlanButton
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
                snapshot, and the first failure stops the rest.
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
                  <strong>{u.name}</strong>
                  <span className="muted small">
                    LXC {u.vmid} · {u.node}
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
