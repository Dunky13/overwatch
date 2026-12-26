import { z } from "zod";
import type { PlanStep, ReclaimInfo } from "@overwatch/protocol";
import type { Json } from "../json.ts";
import { nodeMirror } from "./mirror.ts";
import { allocate, laneSubnet } from "../lanes.ts";
import { field, OPNSENSE, Rows, toOverride, toReservation } from "../integrations/opnsense/index.ts";
import { ProxmoxResources } from "../integrations/proxmox/index.ts";
import { defineAction, notConfigured, PlanError, requireHttp, type ActionContext, type PlanDraft } from "./types.ts";

const Input = z.object({
  // Proxmox node to create the container on; one of SITE_LANES. Default: the first lane.
  node: z.string().optional(),
  app: z.string().regex(/^[a-z0-9-]+$/),
  hostname: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/),
  exposure: z.enum(["gated", "open", "none"]).default("gated"),
  port: z.number().int().min(1).max(65535).optional(),
});

export const BackupJob = z.object({
  data: z.looseObject({
    vmid: z.string().optional(),
    all: z.union([z.number(), z.boolean()]).optional(),
    pool: z.string().optional(),
    // Set when the job only runs on one node.
    node: z.string().optional(),
    storage: z.string().optional(),
    // Absent means enabled.
    enabled: z.coerce.number().optional(),
  }),
});

async function plan(input: z.infer<typeof Input>, ctx: ActionContext): Promise<PlanDraft> {
  const { site } = ctx.env;
  const pve = requireHttp(ctx, "proxmox");
  const opn = requireHttp(ctx, "opnsense");
  const lane = input.node === undefined ? site.lanes[0] : site.lanes.find((l) => l.node === input.node);
  if (!lane)
    throw new PlanError(
      `${input.node ?? "No node"} is not in SITE_LANES (${site.lanes.map((l) => l.node).join(", ")})`,
    );
  // The PVE host's local mirror is the authority; the remote catalog only adds display metadata and a default port.
  const mirror = nodeMirror(ctx.db, lane.node);
  if ("error" in mirror) throw new PlanError(mirror.error, 409);
  if (!mirror.apps.includes(input.app))
    throw new PlanError(
      `app ${input.app} is not in the script mirror on ${lane.node} (${mirror.scriptsDir}/ct, ${mirror.apps.length} apps)`,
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

  const fqdn = `${input.hostname}.${site.domain}`;
  const guests = (await pve.get("/cluster/resources", ProxmoxResources, { type: "vm" })).data;
  const used = new Set(guests.flatMap((g) => (g.vmid === undefined ? [] : [g.vmid])));
  const reservations = (await opn.get(OPNSENSE.keaReservations, Rows)).rows.map(toReservation);
  const alloc = allocate(lane.vlan, used, reservations);
  const warnings: string[] = [];
  if (guests.some((g) => g.name === input.hostname))
    warnings.push(`A guest named ${input.hostname} already exists in Proxmox.`);

  const subnets = (await opn.get(OPNSENSE.keaSubnets, Rows)).rows;
  const cidr = laneSubnet(lane.vlan);
  const subnet = subnets.find((s) => field(s, "subnet") === cidr);
  if (!subnet) throw new PlanError(`Kea has no subnet ${cidr}`, 409);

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
    addToList?: { field: string; values: string[] },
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
        ...(addToList ? { addToList } : {}),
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
      `Rename the DHCP reservation of ${alloc.ip} (${alloc.mac}) to ${input.hostname}`,
      "opnsense",
      "POST",
      `/kea/dhcpv4/set_reservation/${alloc.reclaim.uuid}`,
      reservation,
    );
  } else {
    http(
      "kea-reserve",
      `Reserve ${alloc.ip} for ${input.hostname} in DHCP (${alloc.mac})`,
      "opnsense",
      "POST",
      "/kea/dhcpv4/add_reservation",
      reservation,
    );
  }
  http("kea-apply", "Apply the DHCP change", "opnsense", "POST", "/kea/service/reconfigure", {});
  steps.push({
    id: "install",
    description: `Create container ${alloc.ctid} on ${lane.node} and install ${input.app} from community-scripts (hostname ${input.hostname}, MAC ${alloc.mac}, ${lane.bridge} VLAN ${lane.vlan})`,
    request: {
      kind: "executor",
      hostId: mirror.hostId,
      spec: {
        kind: "community-script.install",
        app: input.app,
        ctid: alloc.ctid,
        hostname: input.hostname,
        mac: alloc.mac,
        bridge: lane.bridge,
        vlan: lane.vlan,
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
      "Delete the old Caddy route",
      "opnsense",
      "POST",
      `/caddy/reverse_proxy/del_handle/${u}`,
      {},
    ),
  );
  reclaimRows.subdomains.forEach((u, i) =>
    http(
      `caddy-del-subdomain-${i + 1}`,
      "Delete the old Caddy hostname",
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
      http("caddy-apply", "Apply the Caddy change", "opnsense", "POST", "/caddy/service/reconfigure", {});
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
      `Publish ${fqdn} in Caddy (${input.exposure === "gated" ? `access list "${site.accessList}"` : "open to everyone"})`,
      "opnsense",
      "POST",
      "/caddy/reverse_proxy/add_subdomain",
      { subdomain: { reverse: reverse.uuid, FromDomain: fqdn, accesslist, Description: `overwatch: ${input.app}` } },
    );
    http("caddy-handle", `Send ${fqdn} to ${alloc.ip}:${port}`, "opnsense", "POST", "/caddy/reverse_proxy/add_handle", {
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
    });
    http("caddy-apply", "Apply the Caddy change", "opnsense", "POST", "/caddy/service/reconfigure", {});
  }

  if (!site.vzdumpJob) {
    warnings.push(
      "SITE_VZDUMP_JOB is not set: the new CT will NOT be added to a vzdump backup job. An app is not done until it is backed up.",
    );
  } else {
    const job = (await pve.get(`/cluster/backup/${encodeURIComponent(site.vzdumpJob)}`, BackupJob)).data;
    if (job.enabled === 0)
      warnings.push(
        `Backup job ${site.vzdumpJob} is switched off: the new container is NOT backed up until you switch it on under Containers, Backup trouble.`,
      );
    const members = (job.vmid ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (job.all === 1 || job.all === true || job.pool)
      warnings.push(`vzdump job ${site.vzdumpJob} selects guests by "all"/pool; no explicit membership step added.`);
    else {
      http(
        "vzdump",
        `Add container ${alloc.ctid} to backup job ${site.vzdumpJob}`,
        "proxmox",
        "PUT",
        `/cluster/backup/${encodeURIComponent(site.vzdumpJob)}`,
        { vmid: [...new Set([...members, String(alloc.ctid)])].join(",") },
        { field: "vmid", values: [String(alloc.ctid)] },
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
    title: `Launch ${meta?.name ?? input.app} as ${input.hostname} on ${lane.node} (CTID ${alloc.ctid}, ${alloc.ip})`,
    confirm: input.hostname,
    steps,
    reclaim,
    warnings,
  };
}

export const launchCommunityScript = defineAction({
  id: "community-scripts.launch",
  name: "New container",
  description:
    "Create an LXC from a community-scripts app on the node you pick: address reservation, install, hostname and access rules, backup job.",
  integration: "proxmox",
  input: Input,
  unavailable(ctx) {
    const missing = notConfigured(ctx, "proxmox", "opnsense");
    if (missing) return missing;
    const errors = ctx.env.site.lanes
      .map((l) => nodeMirror(ctx.db, l.node))
      .map((m) => ("error" in m ? m.error : null));
    return errors.includes(null) ? null : errors.join(" ");
  },
  plan,
});
