import type { Finding, FindingKind } from "@overwatch/protocol";
import { useEffect } from "react";
import { Link, useSearchParams } from "react-router";
import { errorMessage } from "../api.ts";
import { Icon } from "../icons.tsx";
import { useAcknowledgeFinding } from "../queries.ts";
import { useToast } from "../toast.tsx";
import { Badge, Empty, Section } from "../ui.tsx";

const KINDS: [FindingKind, string][] = [
  ["dead-route", "Published, but nothing behind it"],
  ["open", "Open without an access list"],
  ["service", "Protection that is switched off"],
  ["privileged", "Privileged containers"],
  ["identity", "Outside the address plan"],
  ["autostart", "Does not start at boot"],
];

/** `by`: how to name a notice about a machine when its surroundings already say which check, or which machine. */
export function Findings({ list, open = false, by }: { list: Finding[]; open?: boolean; by?: "machine" | "check" }) {
  const ack = useAcknowledgeFinding();
  const toast = useToast();
  return (
    <ul className="findings">
      {list.map((f) => (
        <li key={f.key} className="finding">
          <details open={open}>
            <summary>
              <Badge tone={f.acknowledged ? "muted" : f.severity === "critical" ? "bad" : f.severity}>
                {(by === "machine" ? f.host && f.subject : by === "check" ? f.host?.check : null) ?? f.title}
              </Badge>
              <Icon name="chevron" size={12} />
            </summary>
            <p className="muted">{f.detail}</p>
            <div className="btn-row">
              {f.vmid !== null ? (
                <Link className="btn" to={`/homelab/guests/${f.vmid}`}>
                  Open the container
                </Link>
              ) : null}
              {f.host && by !== "check" ? (
                <Link className="btn" to={`/hosts/${f.host.id}`}>
                  Open the machine
                </Link>
              ) : null}
              <button
                type="button"
                className="btn"
                disabled={ack.isPending}
                aria-label={`${f.acknowledged ? "Report again" : "This is intended"}: ${f.title}`}
                onClick={() =>
                  ack.mutate(
                    { key: f.key, acknowledged: !f.acknowledged },
                    { onError: (e) => toast(errorMessage(e), "bad") },
                  )
                }
              >
                {f.acknowledged ? "Report again" : "This is intended"}
              </button>
            </div>
          </details>
        </li>
      ))}
    </ul>
  );
}

export function SecurityTab({ findings, missing }: { findings: Finding[]; missing: string[] }) {
  // Attention links to one kind of notice: go there, and open it when it is the only one.
  const show = useSearchParams()[0].get("show");
  useEffect(() => {
    if (show) document.getElementById(`notices-${show}`)?.scrollIntoView({ block: "start" });
  }, [show]);
  const open = findings.filter((f) => !f.acknowledged);
  const accepted = findings.filter((f) => f.acknowledged);
  const machines = open.filter((f) => f.kind === "host");
  const checks = [...new Set(machines.map((f) => f.host?.check ?? f.title))];
  return (
    <>
      {missing.length > 0 ? (
        <p className="banner banner-warn" role="note">
          <strong>Not everything is checked.</strong> No current data from {missing.join(", ")}.
        </p>
      ) : null}
      {open.length === 0 ? (
        <Empty title={missing.length > 0 ? "Nothing found so far" : "Nothing to fix"}>
          Overwatch checks access lists and dead routes in Caddy, stopped protection on the firewall, privileged
          containers, start at boot, and whether each container follows the address plan. Each machine checks its own
          SSH settings, stored logins, updates and open services.
        </Empty>
      ) : (
        <>
          <p className="muted small">Open a notice to see what it means and what to do.</p>
          {checks.length > 0 ? (
            <Section id="notices-host" title={`Your machines (${machines.length})`}>
              {checks.map((check) => {
                const list = machines.filter((f) => (f.host?.check ?? f.title) === check);
                return (
                  <details key={check} className="drill" open={show === "host" && checks.length === 1}>
                    <summary>
                      {check} ({list.length})
                    </summary>
                    <Findings list={list} open={show === "host" && machines.length === 1} by="machine" />
                  </details>
                );
              })}
            </Section>
          ) : null}
          {KINDS.map(([kind, title]) => {
            const list = open.filter((f) => f.kind === kind);
            return list.length > 0 ? (
              <Section key={kind} id={`notices-${kind}`} title={`${title} (${list.length})`}>
                <Findings list={list} open={kind === show && list.length === 1} />
              </Section>
            ) : null;
          })}
        </>
      )}
      {accepted.length > 0 ? (
        <details className="drill">
          <summary>Marked as intended ({accepted.length})</summary>
          <Findings list={accepted} />
        </details>
      ) : null}
    </>
  );
}
