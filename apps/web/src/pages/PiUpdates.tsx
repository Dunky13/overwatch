import { useEffect } from "react";
import type { PackageDrift, PiUpdate } from "@overwatch/protocol";
import { errorMessage } from "../api.ts";
import { HostLink } from "../links.tsx";
import { PlanButton } from "../planButton.tsx";
import { useCancelPiUpdate, usePiUpdates } from "../queries.ts";
import { useToast } from "../toast.tsx";
import { Async, Badge, Section, Time } from "../ui.tsx";
import { OldDaemon } from "./Hosts.tsx";

const inHand = (p: PiUpdate) => p.job?.state === "waiting" || p.job?.state === "running";
/** On, and something to install, or too little known to call it up to date. */
const due = (p: PiUpdate) =>
  p.online &&
  !p.blocked &&
  !inHand(p) &&
  (p.job?.state === "failed" || (p.check?.ok === true && (p.check.pending > 0 || p.check.refreshError !== null)));
const names = (l: PiUpdate[]) => l.map((p) => p.name).join(", ");

function Waiting({ p }: { p: PiUpdate }) {
  const c = p.check;
  if (!c)
    return (
      <span className="muted small">
        Not checked
        {p.online
          ? " yet. It looks by itself within a few minutes."
          : p.asleep
            ? ": it is off."
            : ": it is not answering."}
      </span>
    );
  if (!c.ok) return <Badge tone="bad">Could not check: {c.error}</Badge>;
  return (
    <>
      {c.pending > 0 ? (
        <Badge tone={c.security ? "warn" : "info"}>
          {c.pending} {c.pending === 1 ? "package" : "packages"}
          {c.security ? `, ${c.security} security` : ""}
        </Badge>
      ) : c.refreshError === null ? (
        <Badge tone="ok">Nothing waiting</Badge>
      ) : null}
      {c.refreshError !== null ? (
        <span className="muted small">Its package lists could not be refreshed, so more may be waiting.</span>
      ) : null}
      <span className="muted small">
        Checked <Time iso={c.checkedAt} />
      </span>
    </>
  );
}

function Blocked({ p }: { p: PiUpdate }) {
  return (
    <span className="small">
      {p.blocked?.reason} {p.blocked?.oldDaemon ? <OldDaemon id={p.hostId} /> : null}
    </span>
  );
}

function Row({ p }: { p: PiUpdate }) {
  const cancel = useCancelPiUpdate();
  const toast = useToast();
  const { job } = p;
  return (
    <li className="row update-row pi-row">
      <span className="row-main">
        <HostLink name={p.name}>
          <strong>{p.name}</strong>
        </HostLink>
        <span className="muted small">
          {p.online ? "on" : p.asleep ? "off" : "not answering"}
          {p.controlPlane ? ", runs the cluster" : ""}
        </span>
      </span>
      <span className="update-what">
        {job?.state === "running" ? (
          <Badge tone="info">
            Installing updates, started <Time iso={job.at} />
          </Badge>
        ) : job?.state === "waiting" ? (
          <>
            <Badge tone="info">{p.online ? "Waiting for its turn" : "Updates when it is next on"}</Badge>
            <button
              type="button"
              className="btn btn-quiet"
              aria-label={`Take back the update of ${p.name}`}
              disabled={cancel.isPending}
              onClick={() => cancel.mutate(p.hostId, { onError: (e) => toast(errorMessage(e), "bad") })}
            >
              Take back
            </button>
            {p.blocked ? <Blocked p={p} /> : null}
          </>
        ) : (
          <>
            {job?.state === "failed" ? (
              <Badge tone="bad">
                Update failed <Time iso={job.at} />
              </Badge>
            ) : null}
            {p.blocked ? <Blocked p={p} /> : <Waiting p={p} />}
            {job?.state === "succeeded" ? (
              <span className="muted small">
                Updated <Time iso={job.at} />
              </span>
            ) : null}
            {due(p) || (!p.online && job?.state === "failed") ? (
              <PlanButton
                actionId="pi.update"
                input={{ hostIds: [p.hostId] }}
                label={job?.state === "failed" ? `Try the update of ${p.name} again` : `Update ${p.name}`}
              >
                {job?.state === "failed" ? "Try again" : "Update"}
              </PlanButton>
            ) : null}
          </>
        )}
      </span>
      {job?.log && job.state !== "succeeded" ? (
        <details className="update-log">
          <summary>What it did</summary>
          <pre className="mono small log-text" tabIndex={0}>
            {job.log}
          </pre>
        </details>
      ) : null}
    </li>
  );
}

/** Each Pi installs its own updates, so their packages can grow apart. */
function Drift({ drift }: { drift: PackageDrift }) {
  const { compared, notCompared, shared, packages } = drift;
  const behind = compared.filter((p) => p.behind > 0).toSorted((a, b) => b.behind - a.behind);
  return (
    <>
      <h3>Package versions</h3>
      {compared.length < 2 ? (
        <p className="muted">Nothing to compare yet: at least two Pis must have sent their package list.</p>
      ) : packages.length === 0 ? (
        <p>
          <Badge tone="ok">The same</Badge> on {compared.map((p) => p.name).join(", ")} ({shared} packages compared).
        </p>
      ) : (
        <>
          <p>
            <Badge tone="info">
              {packages.length} of {shared} packages differ
            </Badge>{" "}
            Older versions on {behind.map((p) => `${p.name} (${p.behind})`).join(", ")}.
          </p>
          <details>
            <summary>Which packages</summary>
            <table className="rtable" aria-label="Packages with different versions">
              <thead>
                <tr>
                  <th scope="col">Package</th>
                  <th scope="col">Versions, newest first</th>
                </tr>
              </thead>
              <tbody>
                {packages.map((p) => (
                  <tr key={p.name}>
                    <th scope="row" data-label="Package">
                      {p.name}
                    </th>
                    <td data-label="Versions">
                      <div>
                        {p.versions.map((v) => (
                          <span key={v.version} className="block">
                            <span className="mono">{v.version}</span>{" "}
                            <span className="muted small">on {v.on.join(", ")}</span>
                          </span>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      )}
      {notCompared.length > 0 ? (
        <p className="muted small">
          Not compared, no current package list: {notCompared.join(", ")}. That takes daemon 0.1.8 or newer and a check
          for updates.
        </p>
      ) : null}
    </>
  );
}

/** Package updates of the Raspberry Pis themselves. Each has its own system, so each one installs them itself. */
export function PiUpdates() {
  const q = usePiUpdates();
  const loaded = q.data !== undefined;
  useEffect(() => {
    if (loaded && window.location.hash === "#updates")
      document.getElementById("updates")?.scrollIntoView({ block: "start" });
  }, [loaded]);
  return (
    <Section title="System updates" id="updates">
      <Async q={q}>
        {({ pis, drift }) => {
          // A Pi that is off has nothing to show unless an update is waiting for it or went wrong.
          const quiet = pis.filter((p) => p.asleep && !inHand(p) && p.job?.state !== "failed");
          const listed = pis.filter((p) => !quiet.includes(p));
          const now = listed.filter(due);
          return pis.length === 0 ? (
            <p className="muted">No machine with the Raspberry Pi role is paired.</p>
          ) : (
            <>
              <ul className="rows">
                {listed.map((p) => (
                  <Row key={p.hostId} p={p} />
                ))}
              </ul>
              {quiet.length > 0 ? (
                <p className="muted">
                  Off on purpose, not checked: {names(quiet)}.{" "}
                  {quiet.length === 1 ? "It can update itself" : "They can update themselves"} when next on.
                </p>
              ) : null}
              <div className="btn-row update-actions">
                {now.length > 1 ? (
                  <PlanButton
                    className="btn btn-primary"
                    actionId="pi.update"
                    input={{ hostIds: now.map((p) => p.hostId) }}
                  >
                    Update {names(now)}
                  </PlanButton>
                ) : null}
                {quiet.length > 0 ? (
                  <PlanButton actionId="pi.update" input={{ hostIds: quiet.map((p) => p.hostId) }}>
                    {quiet.length === 1 ? `Update ${names(quiet)}` : `Update the ${quiet.length} others`} when next on
                  </PlanButton>
                ) : null}
              </div>
              <p className="muted small">
                Each Pi has its own system, so each one installs its own updates, one Pi at a time. A kernel that comes
                from the network stays as it is. You see the plan first.
              </p>
              {pis.length > 1 ? <Drift drift={drift} /> : null}
            </>
          );
        }}
      </Async>
    </Section>
  );
}
