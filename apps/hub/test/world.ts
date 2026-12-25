import { executorJobs } from "../src/db/schema.ts";
import { enrolHost } from "../src/integrations/daemons/hosts.ts";
import type { AppDeps } from "../src/app.ts";
import { fakeFetch, fullEnv, makeApp, seedMirror, type Call } from "./helpers.ts";

const PVE = "https://pve.test:8006/api2/json";
const OPN = "https://opn.test/api";

export type World = {
  guests?: object[];
  reservations?: object[];
  overrides?: object[];
  subdomains?: object[];
  handles?: object[];
  failOn?: string;
  pveDown?: boolean;
  // Successive HTTP statuses the new hostname answers with (then 200).
  siteStatuses?: number[];
  // The backup job's member list, read each time it is asked for.
  backupMembers?: () => string | undefined;
  // What the token may do on any storage it asks about.
  permissions?: Record<string, number>;
  // Backups that Proxmox is working on.
  backingUp?: object[];
};

export function world(w: World = {}) {
  return fakeFetch((c: Call) => {
    const path = c.url.split("?")[0] ?? "";
    if (w.failOn && c.method === "POST" && path.endsWith(w.failOn)) return { body: { result: "failed" } };
    if (c.method === "GET") {
      if (c.url === "https://budget.example.net/") return { status: w.siteStatuses?.shift() ?? 200, body: "ok" };
      if (w.pveDown && c.url.startsWith(PVE)) return { status: 500, body: "pve exploded" };
      if (c.url === "https://catalog.test/apps.json")
        return {
          body: [
            { slug: "actualbudget", name: "Actual Budget", type: "ct", interface_port: 5006, description: null },
            { slug: "docker", name: "Docker", type: "addon" },
          ],
        };
      if (path === `${PVE}/cluster/resources`)
        return {
          body: {
            data: w.guests ?? [
              { type: "lxc", vmid: 604, name: "stopped", node: "pve", status: "stopped" },
              { type: "qemu", vmid: 100, name: "vm", node: "pve", status: "running" },
            ],
          },
        };
      if (path === `${PVE}/nodes/pve/tasks`) return { body: { data: w.backingUp ?? [] } };
      if (path === `${PVE}/access/permissions`)
        return { body: { data: { [new URL(c.url).searchParams.get("path") ?? ""]: w.permissions ?? {} } } };
      if (path === `${PVE}/cluster/backup/backup-1`)
        return { body: { data: { vmid: w.backupMembers ? w.backupMembers() : "601,602" } } };
      if (path === `${PVE}/cluster/backup/backup-1/included_volumes`)
        return { body: { data: { children: [{ id: 601 }, { id: 602 }] } } };
      if (path === `${OPN}/kea/dhcpv4/search_reservation`) return { body: { rows: w.reservations ?? [] } };
      if (path === `${OPN}/kea/dhcpv4/search_subnet`)
        return { body: { rows: [{ uuid: "subnet-uuid", subnet: "10.100.6.0/24" }] } };
      if (path === `${OPN}/unbound/settings/search_host_override`) return { body: { rows: w.overrides ?? [] } };
      if (path === `${OPN}/caddy/reverse_proxy/search_reverse_proxy`)
        return { body: { rows: [{ uuid: "rev-1", FromDomain: "*.example.net" }] } };
      if (path === `${OPN}/caddy/reverse_proxy/search_subdomain`) return { body: { rows: w.subdomains ?? [] } };
      if (path === `${OPN}/caddy/reverse_proxy/search_handle`) return { body: { rows: w.handles ?? [] } };
      if (path === `${OPN}/caddy/reverse_proxy/search_access_list`)
        return { body: { rows: [{ uuid: "acl-1", accesslistName: "LAN and VPN" }] } };
      return undefined;
    }
    return { body: { result: "saved", uuid: `uuid-${path.split("/").pop()}`, data: "ok" } };
  });
}

export const launch = { app: "actualbudget", hostname: "budget", exposure: "gated" };
export const PVE_URL = PVE;
export const jsonH = { "content-type": "application/json" };

export async function setup(w: World = {}, env: Record<string, string> = fullEnv, extra: Partial<AppDeps> = {}) {
  const f = world(w);
  // The executor "daemon": whenever the engine sleeps between job polls, complete queued jobs.
  let tick = () => {};
  const ctx = await makeApp({
    env,
    fetch: f.fn,
    overrides: {
      lookup: async () => ["10.100.1.1"],
      sleep: async () => {
        tick();
        await new Promise((r) => setTimeout(r, 1));
      },
      ...extra,
    },
  });
  tick = () =>
    void ctx.db
      .update(executorJobs)
      .set({ status: "succeeded", exitCode: 0, logTail: "ok", finishedAt: new Date() })
      .run();
  const pveHost = enrolHost(ctx.db, { name: "pve-local", roles: ["pve"], executor: true }, new Date());
  seedMirror(ctx.db, pveHost.hostId, ["actualbudget", "docker", "other-app"]);
  const plan = async (id: string, input: object) =>
    ctx.app.inject({ method: "POST", url: `/api/actions/${id}/plan`, headers: jsonH, payload: { input } });
  const execute = async (planId: string, body: object) =>
    ctx.app.inject({ method: "POST", url: `/api/actions/plans/${planId}/execute`, headers: jsonH, payload: body });
  return {
    ...ctx,
    f,
    plan,
    execute,
    pveHost,
    setTick: (fn: () => void) => {
      tick = fn;
    },
  };
}
