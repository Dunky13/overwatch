import type { ReactNode } from "react";
import { Link } from "react-router";
import type { IntegrationSnapshot } from "@overwatch/protocol";
import { sentence } from "./format.ts";
import { useIntegration } from "./queries.ts";
import { Badge, Empty, ErrorState, Loading, Time } from "./ui.tsx";

type Id = IntegrationSnapshot["id"];

// Wraps one integration: not-configured shows why and which env vars are missing, errors keep the last data.
function Gate({ id, title, render }: { id: Id; title: string; render: (s: IntegrationSnapshot) => ReactNode }) {
  const q = useIntegration(id);
  if (q.isPending) return <Loading label={`Loading ${title}`} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const { status, snapshot } = q.data;
  // The hub reports an integration it has not polled yet as not configured with reason "not started".
  if (status.status === "not-configured" && status.reason === "not started")
    return <Empty title={`${title} is starting`}>Waiting for the hub's first poll.</Empty>;
  if (status.status === "not-configured")
    return (
      <Empty title={`${title} is not configured`}>
        {sentence(status.reason ?? "Missing configuration")} Set the variables on the hub and restart it. See{" "}
        <Link to="/settings">Settings</Link>.
      </Empty>
    );
  return (
    <>
      {status.status === "error" ? (
        <p className="banner banner-bad" role="alert">
          {title} last poll failed{snapshot ? ", showing the last good data" : ""}:{" "}
          {status.lastError ?? "unknown error"}
        </p>
      ) : (
        <p className="muted small">
          Polled <Time iso={status.lastPollAt} /> <Badge tone="ok">OK</Badge>
        </p>
      )}
      {snapshot && snapshot.id === id ? render(snapshot) : <Empty title="Waiting for the first poll" />}
    </>
  );
}

type Data<I extends Id> = Extract<IntegrationSnapshot, { id: I }>["data"];
type Kids<I extends Id> = { children: (data: Data<I>) => ReactNode };
export const ProxmoxGate = ({ children }: Kids<"proxmox">) => (
  <Gate id="proxmox" title="Proxmox VE" render={(s) => (s.id === "proxmox" ? children(s.data) : null)} />
);
export const OpnsenseGate = ({ children }: Kids<"opnsense">) => (
  <Gate id="opnsense" title="OPNsense" render={(s) => (s.id === "opnsense" ? children(s.data) : null)} />
);
export const TailscaleGate = ({ children }: Kids<"tailscale">) => (
  <Gate id="tailscale" title="Tailscale" render={(s) => (s.id === "tailscale" ? children(s.data) : null)} />
);
export const K3sGate = ({ children }: Kids<"k3s">) => (
  <Gate id="k3s" title="k3s" render={(s) => (s.id === "k3s" ? children(s.data) : null)} />
);
export const ForgesGate = ({ children }: Kids<"forges">) => (
  <Gate id="forges" title="Forges" render={(s) => (s.id === "forges" ? children(s.data) : null)} />
);
