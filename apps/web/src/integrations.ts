import { useIntegration } from "./queries.ts";

// Typed snapshot accessors: null while loading, not configured or before the first poll.
export function useProxmoxData() {
  const q = useIntegration("proxmox");
  return {
    status: q.data?.status ?? null,
    data: q.data?.snapshot?.id === "proxmox" ? q.data.snapshot.data : null,
    pending: q.isPending,
    failed: q.isError,
  };
}
export function useOpnsenseData() {
  const q = useIntegration("opnsense");
  return {
    status: q.data?.status ?? null,
    data: q.data?.snapshot?.id === "opnsense" ? q.data.snapshot.data : null,
    pending: q.isPending,
    failed: q.isError,
  };
}
export function useForgesData() {
  const q = useIntegration("forges");
  return {
    status: q.data?.status ?? null,
    data: q.data?.snapshot?.id === "forges" ? q.data.snapshot.data : null,
    pending: q.isPending,
    failed: q.isError,
  };
}
export function useK3sData() {
  const q = useIntegration("k3s");
  return {
    status: q.data?.status ?? null,
    data: q.data?.snapshot?.id === "k3s" ? q.data.snapshot.data : null,
    pending: q.isPending,
    failed: q.isError,
  };
}
export function useTailscaleData() {
  const q = useIntegration("tailscale");
  return {
    status: q.data?.status ?? null,
    data: q.data?.snapshot?.id === "tailscale" ? q.data.snapshot.data : null,
    pending: q.isPending,
    failed: q.isError,
  };
}
export function usePrinterData() {
  const q = useIntegration("printer");
  return {
    status: q.data?.status ?? null,
    data: q.data?.snapshot?.id === "printer" ? q.data.snapshot.data : null,
    pending: q.isPending,
    failed: q.isError,
  };
}

export function usePrinter3dData() {
  const q = useIntegration("printer3d");
  return {
    status: q.data?.status ?? null,
    data: q.data?.snapshot?.id === "printer3d" ? q.data.snapshot.data : null,
    pending: q.isPending,
    failed: q.isError,
  };
}

type Reading = Pick<ReturnType<typeof useProxmoxData>, "status" | "pending" | "failed"> & { data: unknown };
/** Asked for and not answered: what is on screen is an earlier reading, or nothing. */
export const unread = (i: Reading) => i.failed || i.status?.status === "error";
/** Says so, and whether what is on screen is an earlier reading. */
export const unreadText = (name: string, i: Reading): string | null =>
  unread(i) ? `${name} could not be read${i.data ? ": this is the last reading" : ""}.` : null;
/** Read now, or not set up at all: nothing is missing without anyone knowing. */
export const settled = (i: Reading) => !i.pending && !unread(i) && i.status?.reason !== "not started";

// Why an integration-backed number is missing, so a KPI never claims "not configured" while it is loading or failing.
export function missingCaption(
  name: string,
  i: { status: { status: string; reason: string | null } | null; pending: boolean },
): string {
  if (i.pending) return "Loading…";
  if (i.status?.status === "error") return `${name} unreachable`;
  if (i.status?.reason === "not started") return "Waiting for the first poll";
  if (i.status?.status === "not-configured") return `${name} not configured`;
  return "No data yet";
}

export const gatewayUp = (status: string): boolean => /online|up|none/i.test(status);

export const shortName = (s: string) => s.trim().toLowerCase().split(".")[0] ?? "";

/** Cluster nodes whose machine was switched off on purpose. One that is out of service while its machine reports is broken. */
export function restingNodes(
  nodes: { name: string; ready: boolean }[],
  hosts: { name: string; asleep: boolean }[],
): ReadonlySet<string> {
  const asleep = new Set(hosts.filter((h) => h.asleep).map((h) => shortName(h.name)));
  return new Set(nodes.filter((n) => !n.ready && asleep.has(shortName(n.name))).map((n) => n.name));
}
