import { z } from "zod";
import type { PlanStep, ReclaimInfo } from "@overwatch/protocol";
import type { Json } from "../json.ts";
import { executorMirror } from "./mirror.ts";
import {
  field,
  OPNSENSE,
  Rows,
  toOverride,
  toReservation,
  type KeaReservation,
} from "../integrations/opnsense/index.ts";
import { ProxmoxResources } from "../integrations/proxmox/index.ts";
import { defineAction, notConfigured, PlanError, requireHttp, type ActionContext, type PlanDraft } from "./types.ts";

const Input = z.object({
  app: z.string().regex(/^[a-z0-9-]+$/),
  hostname: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/),
  exposure: z.enum(["gated", "open", "none"]).default("gated"),
  port: z.number().int().min(1).max(65535).optional(),
});

export const MIN_N = 4;
export const MAX_N = 99;

// CTID 6NN <-> 10.100.80.NN <-> 02:ab:cd:00:06:NN; the decimal octet is used as a literal hex pair, so only 04..99 is valid.
export function deriveIdentity(n: number, subnetPrefix = "10.100.80") {
  if (!Number.isInteger(n) || n < MIN_N || n > MAX_N)
    throw new PlanError(`identity convention is only valid for 04..99, got ${n}`);
  const nn = String(n).padStart(2, "0");
  return { n, ctid: 600 + n, ip: `${subnetPrefix}.${n}`, mac: `02:ab:cd:00:06:${nn}` };
}

export type Allocation = ReturnType<typeof deriveIdentity> & { reclaim: KeaReservation | null };

// Lowest N whose CTID is unused by any CT/VM (stopped included) and whose Kea state is free or reclaimable.
export function allocate(
  usedVmids: ReadonlySet<number>,
  reservations: readonly KeaReservation[],
  subnetPrefix = "10.100.80",
): Allocation {
  for (let n = MIN_N; n <= MAX_N; n++) {
    const id = deriveIdentity(n, subnetPrefix);
    if (usedVmids.has(id.ctid)) continue;
    const atIp = reservations.find((r) => r.ip === id.ip);
    if (atIp && atIp.mac !== id.mac) continue; // someone else owns this address: skip, never steal
    if (reservations.some((r) => r.mac === id.mac && r.ip !== id.ip)) continue; // convention MAC already bound elsewhere
    return { ...id, reclaim: atIp ?? null };
  }
  throw new PlanError(
    `no free slot between ${MIN_N} and ${MAX_N} (all CTIDs 6${String(MIN_N).padStart(2, "0")}..6${MAX_N} are used or owned by other MACs)`,
    409,
  );
}

const subnetPrefixOf = (cidr: string): string => {
  const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.0\/24$/.exec(cidr);
  if (!m || m[1] === undefined) throw new PlanError(`SITE_KEA_SUBNET must be an IPv4 /24 (got ${cidr})`, 409);
  return m[1];
};

const BackupJob = z.object({
  data: z.looseObject({
    vmid: z.string().optional(),
    all: z.union([z.number(), z.boolean()]).optional(),
    pool: z.string().optional(),
  }),
});

async function plan(input: z.infer<typeof Input>, ctx: ActionContext): Promise<PlanDraft> {
  const { site } = ctx.env;
  const pve = requireHttp(ctx, "proxmox");
  const opn = requireHttp(ctx, "opnsense");
  // The PVE host's local mirror is the authority; the remote catalog only adds display metadata and a default port.
  const mirror = executorMirror(ctx.db);
  if ("error" in mirror) throw new PlanError(mirror.error, 409);
  if (!mirror.apps.includes(input.app))
    throw new PlanError(
      `app ${input.app} is not in the PVE host's script mirror (${mirror.scriptsDir}/ct, ${mirror.apps.length} apps)`,
      404,
    );
  const meta = ctx.catalog ? await ctx.catalog.get(input.app).catch(() => null) : null;
  if (meta && meta.type !== "ct")
    throw new PlanError(`${input.app} is a ${meta.type} script; only container (ct) scripts are supported`);
  const publish = input.exposure !== "none";
  const port = input.port ?? meta?.port ?? null;
  if (publish && port === null) throw new PlanError("this app has no default port: pass `port` or use exposure none");
  if (publish && site.localDns === "unbound" && !site.caddyIp)
    throw new PlanError("SITE_CADDY_IP is required to publish a hostname with SITE_LOCAL_DNS=unbound", 409);

  const prefix = subnetPrefixOf(site.keaSubnet);
  const fqdn = `${input.hostname}.${site.domain}`;
  const guests = (await pve.get("/cluster/resources", ProxmoxResources, { type: "vm" })).data;
  const used = new Set(guests.flatMap((g) => (g.vmid === undefined ? [] : [g.vmid])));
  const reservations = (await opn.get(OPNSENSE.keaReservations, Rows)).rows.map(toReservation);
  const alloc = allocate(used, reservations, prefix);
  const warnings: string[] = [];
  if (guests.some((g) => g.name === input.hostname))
    warnings.push(`A guest named ${input.hostname} already exists in Proxmox.`);

  const subnets = (await opn.get(OPNSENSE.keaSubnets, Rows)).rows;
  const subnet = subnets.find((s) => field(s, "subnet") === site.keaSubnet);
  if (!subnet) throw new PlanError(`Kea has no subnet ${site.keaSubnet}`, 409);

  const [overrides, domains, subdomains, handles, accessLists] = await Promise.all([
    opn.get(OPNSENSE.unboundOverrides, Rows),
    opn.get(OPNSENSE.caddyDomains, Rows),
    opn.get(OPNSENSE.caddySubdomains, Rows),
    opn.get(OPNSENSE.caddyHandles, Rows),
    opn.get(OPNSENSE.caddyAccessLists, Rows),
  ]);

  // Reclaim = rename of the three records that carry the dead app's name.
  let reclaim: z.infer<typeof ReclaimInfo> | null = null;
  const reclaimRows: { overrides: string[]; subdomains: string[]; handles: string[] } = {
    overrides: [],
    subdomains: [],
    handles: [],
  };
  if (alloc.reclaim) {
    const oldHost = alloc.reclaim.hostname ?? "";
    const oldFqdn = oldHost ? `${oldHost}.${site.domain}` : "";
    const records: z.infer<typeof ReclaimInfo>["records"] = [
      {
        kind: "kea-reservation",
        uuid: alloc.reclaim.uuid,
        label: `${alloc.reclaim.ip} ${alloc.reclaim.mac} ${oldHost || "(no hostname)"}`,
      },
    ];
    for (const o of overrides.rows.map(toOverride)) {
      if (oldHost && o.hostname === oldHost && o.domain === site.domain) {
        records.push({ kind: "unbound-override", uuid: o.uuid, label: `${o.hostname}.${o.domain} -> ${o.ip}` });
        reclaimRows.overrides.push(o.uuid);
      }
    }
    const oldSubs = subdomains.rows.filter((s) => oldFqdn !== "" && field(s, "FromDomain") === oldFqdn);
    for (const s of oldSubs) {
      records.push({ kind: "caddy-subdomain", uuid: s.uuid, label: oldFqdn });
      reclaimRows.subdomains.push(s.uuid);
    }
    for (const h of handles.rows) {
      if (oldSubs.some((s) => s.uuid === field(h, "subdomain")) || field(h, "ToDomain") === alloc.ip) {
        records.push({
          kind: "caddy-handle",
          uuid: h.uuid,
          label: `${field(h, "ToDomain") ?? "?"}:${field(h, "ToPort") ?? "?"}`,
        });
        reclaimRows.handles.push(h.uuid);
      }
    }
    reclaim = {
      ctid: alloc.ctid,
      ip: alloc.ip,
      oldHostname: oldHost,
      records,
      confirm: `reclaim ${alloc.ctid} ${oldHost || alloc.ip}`,
    };
    warnings.push(
      `Reclaiming ${alloc.ip} (CTID ${alloc.ctid}) from stale reservation "${oldHost || "no hostname"}": ${records.length} record(s) will be renamed or deleted.`,
    );
  }

  const steps: PlanStep[] = [];
  const http = (
    id: string,
    description: string,
    target: "opnsense" | "proxmox",
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: Json,
  ): void => {
    steps.push({
      id,
      description,
      request: {
        kind: "http",
        target,
        method,
        path,
        query: {},
        contentType: "json",
        ...(body !== undefined ? { body } : {}),
      },
    });
  };

  const reservation = {
    reservation: {
      subnet: subnet.uuid,
      ip_address: alloc.ip,
      hw_address: alloc.mac,
      hostname: input.hostname,
      description: `overwatch: ${input.app}`,
    },
  };
  if (alloc.reclaim) {
    http(
      "kea-reserve",
      `Rename Kea reservation ${alloc.ip} (${alloc.mac}) to ${input.hostname}`,
      "opnsense",
      "POST",
      `/kea/dhcpv4/set_reservation/${alloc.reclaim.uuid}`,
      reservation,
    );
  } else {
    http(
      "kea-reserve",
      `Create Kea reservation ${alloc.ip} (${alloc.mac}) for ${input.hostname}`,
      "opnsense",
      "POST",
      "/kea/dhcpv4/add_reservation",
      reservation,
    );
  }
  http("kea-apply", "Apply Kea configuration", "opnsense", "POST", "/kea/service/reconfigure", {});
  steps.push({
    id: "install",
    description: `Run community-scripts ${input.app} on the PVE host as CTID ${alloc.ctid} (hostname ${input.hostname}, MAC ${alloc.mac})`,
    request: {
      kind: "executor",
      spec: {
        kind: "community-script.install",
        app: input.app,
        ctid: alloc.ctid,
        hostname: input.hostname,
        mac: alloc.mac,
      },
    },
  });

  reclaimRows.overrides.forEach((u, i) =>
    http(
      `unbound-del-${i + 1}`,
      "Delete the old host override (reclaim)",
      "opnsense",
      "POST",
      `/unbound/settings/del_host_override/${u}`,
      {},
    ),
  );
  reclaimRows.handles.forEach((u, i) =>
    http(
      `caddy-del-handle-${i + 1}`,
      "Delete the old Caddy handle (reclaim)",
      "opnsense",
      "POST",
      `/caddy/reverse_proxy/del_handle/${u}`,
      {},
    ),
  );
  reclaimRows.subdomains.forEach((u, i) =>
    http(
      `caddy-del-subdomain-${i + 1}`,
      "Delete the old Caddy subdomain (reclaim)",
      "opnsense",
      "POST",
      `/caddy/reverse_proxy/del_subdomain/${u}`,
      {},
    ),
  );

  if (!publish) {
    if (reclaimRows.overrides.length > 0)
      http("unbound-apply", "Apply Unbound configuration", "opnsense", "POST", "/unbound/service/reconfigure", {});
    if (reclaimRows.subdomains.length + reclaimRows.handles.length > 0)
      http("caddy-apply", "Apply Caddy configuration", "opnsense", "POST", "/caddy/service/reconfigure", {});
  }

  if (publish) {
    const reverse =
      domains.rows.find((d) => field(d, "FromDomain") === `*.${site.domain}`) ??
      domains.rows.find((d) => field(d, "FromDomain") === site.domain);
    if (!reverse) throw new PlanError(`Caddy has no base domain ${site.domain} or *.${site.domain}`, 409);
    let accesslist = "";
    if (input.exposure === "gated") {
      const acl = accessLists.rows.find((a) => field(a, "accesslistName", "accesslist", "name") === site.accessList);
      if (!acl) throw new PlanError(`Caddy access list "${site.accessList}" not found`, 409);
      accesslist = acl.uuid;
    }
    if (subdomains.rows.some((s) => field(s, "FromDomain") === fqdn && !reclaimRows.subdomains.includes(s.uuid))) {
      throw new PlanError(`Caddy already has a subdomain ${fqdn}`, 409);
    }
    // Wildcard DNS (the default) needs no per-app record; only split-horizon sites write an Unbound override.
    const caddyIp = site.localDns === "unbound" ? site.caddyIp : undefined;
    if (caddyIp) {
      const existingOverride = overrides.rows
        .map(toOverride)
        .find(
          (o) => o.hostname === input.hostname && o.domain === site.domain && !reclaimRows.overrides.includes(o.uuid),
        );
      const host = {
        host: {
          enabled: "1",
          hostname: input.hostname,
          domain: site.domain,
          rr: "A",
          server: caddyIp,
          description: `overwatch: ${input.app}`,
        },
      };
      if (existingOverride)
        http(
          "unbound-add",
          `Update Unbound override ${fqdn} -> ${caddyIp}`,
          "opnsense",
          "POST",
          `/unbound/settings/set_host_override/${existingOverride.uuid}`,
          host,
        );
      else
        http(
          "unbound-add",
          `Add Unbound override ${fqdn} -> ${caddyIp}`,
          "opnsense",
          "POST",
          "/unbound/settings/add_host_override",
          host,
        );
      http("unbound-apply", "Apply Unbound configuration", "opnsense", "POST", "/unbound/service/reconfigure", {});
    }
    http(
      "caddy-subdomain",
      `Add Caddy subdomain ${fqdn} (${input.exposure === "gated" ? `access list "${site.accessList}"` : "open to everyone"})`,
      "opnsense",
      "POST",
      "/caddy/reverse_proxy/add_subdomain",
      { subdomain: { reverse: reverse.uuid, FromDomain: fqdn, accesslist, Description: `overwatch: ${input.app}` } },
    );
    http(
      "caddy-handle",
      `Add Caddy handle ${fqdn} -> ${alloc.ip}:${port}`,
      "opnsense",
      "POST",
      "/caddy/reverse_proxy/add_handle",
      {
        handle: {
          reverse: reverse.uuid,
          subdomain: "$ref:caddy-subdomain.uuid",
          HandleType: "handle",
          HandlePath: "",
          HandleDirective: "reverse_proxy",
          ToDomain: alloc.ip,
          ToPort: String(port),
          Description: `overwatch: ${input.app}`,
        },
      },
    );
    http("caddy-apply", "Apply Caddy configuration", "opnsense", "POST", "/caddy/service/reconfigure", {});
  }

  if (!site.vzdumpJob) {
    warnings.push(
      "SITE_VZDUMP_JOB is not set: the new CT will NOT be added to a vzdump backup job. An app is not done until it is backed up.",
    );
  } else {
    const job = (await pve.get(`/cluster/backup/${encodeURIComponent(site.vzdumpJob)}`, BackupJob)).data;
    const members = (job.vmid ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (job.all === 1 || job.all === true || job.pool)
      warnings.push(`vzdump job ${site.vzdumpJob} selects guests by "all"/pool; no explicit membership step added.`);
    else {
      http(
        "vzdump",
        `Add CTID ${alloc.ctid} to vzdump job ${site.vzdumpJob}`,
        "proxmox",
        "PUT",
        `/cluster/backup/${encodeURIComponent(site.vzdumpJob)}`,
        { vmid: [...new Set([...members, String(alloc.ctid)])].join(",") },
      );
    }
  }

  if (publish) {
    steps.push({
      id: "verify",
      description: `Verify https://${fqdn}/ answers through real DNS and Caddy (normal TLS, retried for ~2 minutes)`,
      request: { kind: "verify", url: `https://${fqdn}/`, attempts: 12, intervalSec: 10 },
    });
  }

  return {
    title: `Launch ${meta?.name ?? input.app} as ${input.hostname} (CTID ${alloc.ctid}, ${alloc.ip})`,
    confirm: input.hostname,
    steps,
    reclaim,
    warnings,
  };
}

export const launchCommunityScript = defineAction({
  id: "community-scripts.launch",
  name: "Launch a community-scripts app",
  description:
    "Create an LXC from a community-scripts app: Kea reservation, install via the PVE daemon, Unbound + Caddy publishing, vzdump membership.",
  integration: "proxmox",
  input: Input,
  unavailable: (ctx) =>
    notConfigured(ctx, "proxmox", "opnsense") ?? ((m) => ("error" in m ? m.error : null))(executorMirror(ctx.db)),
  plan,
});
