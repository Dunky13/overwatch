import {
  BACKUP_STALE_DAYS,
  backupsWorstFirst,
  repoPath,
  waitsForRunner,
  type AttentionItem,
  type Finding,
  type HomelabView,
  type HostSummary,
  type IntegrationSnapshot,
  type IntegrationStatus,
  type PiUpdate,
  type Severity,
  jobCancelled,
  volumeKey,
} from "@overwatch/protocol";
import { compareAgentConfig } from "./configDrift.ts";
import { noRoom } from "./integrations/proxmox/index.ts";
import { type allSections, isDiskImage, shortName } from "./integrations/daemons/hosts.ts";

export const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
// A healthy runner picks a job up in seconds; a quarter hour means no runner is taking it.
const CI_QUEUED_WARN_MIN = 15;
// An hour queued blocks the push it belongs to for too long to be a hiccup.
const CI_QUEUED_CRITICAL_MIN = 60;
// Homelab pipelines finish well inside an hour; a longer run is usually hung.
const CI_RUNNING_WARN_MIN = 60;

export type AttentionHost = { summary: HostSummary; sections: ReturnType<typeof allSections> };
export type AttentionInput = {
  now: Date;
  hosts: AttentionHost[];
  snapshots: IntegrationSnapshot[];
  statuses: IntegrationStatus[];
  // vmids that were running about 24 hours ago (from stored guest.running samples).
  guestsRunningYesterday: Set<number>;
  // Daemons waiting for the owner to approve their pairing.
  pairings?: { id: string; hostname: string; code: string }[];
  // Volumes the owner hid on the Storage page.
  ignoredVolumes?: ReadonlySet<string>;
  homelab?: Pick<HomelabView, "updates" | "findings">;
  piUpdates?: PiUpdate[];
};

type Data<Id extends IntegrationSnapshot["id"]> = Extract<IntegrationSnapshot, { id: Id }>["data"];
export type Snapshots = {
  proxmox: Data<"proxmox"> | null;
  opnsense: Data<"opnsense"> | null;
  forges: Data<"forges"> | null;
  k3s: Data<"k3s"> | null;
  tailscale: Data<"tailscale"> | null;
  printer: Data<"printer"> | null;
  printer3d: Data<"printer3d"> | null;
};

export function unpackSnapshots(list: IntegrationSnapshot[]): Snapshots {
  const out: Snapshots = {
    proxmox: null,
    opnsense: null,
    forges: null,
    k3s: null,
    tailscale: null,
    printer: null,
    printer3d: null,
  };
  for (const s of list) {
    if (s.id === "proxmox") out.proxmox = s.data;
    else if (s.id === "opnsense") out.opnsense = s.data;
    else if (s.id === "forges") out.forges = s.data;
    else if (s.id === "k3s") out.k3s = s.data;
    else if (s.id === "tailscale") out.tailscale = s.data;
    else if (s.id === "printer") out.printer = s.data;
    else if (s.id === "printer3d") out.printer3d = s.data;
  }
  return out;
}

const rank: Record<Severity, number> = { critical: 0, warn: 1, info: 2 };

const isDirty = (g: { staged: number; modified: number; untracked: number }) => g.staged + g.modified + g.untracked > 0;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const freeSpace = (g: { disk: number; maxdisk: number }) => {
  const free = Math.max(0, g.maxdisk - g.disk);
  return free < 1e9 ? `${Math.round(free / 1e6)} MB` : `${(free / 1e9).toFixed(1)} GB`;
};
const andMore = (total: number, shown: number) => (total > shown ? ` and ${total - shown} more` : "");
/** A page opened at one of its rows: the web marks that row and scrolls to it. */
const at = (page: string, row: string, id: string) => `${page}?${new URLSearchParams({ [row]: id })}`;
const size = (b: number) => (b >= 1e12 ? `${Number((b / 1e12).toFixed(1))} TB` : `${Math.round(b / 1e9)} GB`);
/** "3 hours", for a sentence. */
const span = (now: Date, iso: string) => {
  const min = Math.max(0, (now.getTime() - Date.parse(iso)) / MIN_MS);
  if (min < 90) return plural(Math.round(min), "minute");
  return min < 2 * 1440 ? plural(Math.round(min / 60), "hour") : plural(Math.round(min / 1440), "day");
};
const agoDays = (now: Date, iso: string) => (now.getTime() - Date.parse(iso)) / DAY_MS;

export function computeAttention(input: AttentionInput): AttentionItem[] {
  const { now } = input;
  const items: AttentionItem[] = [];
  const add = (i: AttentionItem) => items.push(i);
  const snaps = unpackSnapshots(input.snapshots);
  // Offline hosts compare on their stored section: a stale copy stays stale while the machine is off.
  const drift = compareAgentConfig(input.hosts);

  for (const h of input.hosts) {
    const { summary: s, sections } = h;
    const hostSrc = { type: "host" as const, id: s.id, href: `/hosts/${s.id}` };
    const addHost = (i: AttentionItem) => add({ ...i, host: { id: s.id, name: s.name } });

    const d = drift.get(s.id);
    if (d?.reference && (d.differingFiles > 0 || d.missingSkills.length > 0)) {
      const counts = [
        d.differingFiles > 0 ? plural(d.differingFiles, "file") : null,
        d.missingSkills.length > 0 ? plural(d.missingSkills.length, "skill") : null,
      ].filter((c) => c !== null);
      const lines = [
        ...d.rows.filter((r) => r.status === "differs" || r.status === "missing").map((r) => `${r.path} (${r.status})`),
        ...d.missingSkills.map((m) => `skill ${m.name} (missing)`),
      ];
      addHost({
        id: `config-drift:${s.id}`,
        severity: "info",
        kind: "config-drift",
        title: `Agent config on ${s.name} differs from ${d.reference}: ${counts.join(", ")}`,
        detail: `${lines.slice(0, 5).join(", ")}${andMore(lines.length, 5)}`,
        source: hostSrc,
      });
    }

    if (!s.online && !s.asleep) {
      addHost({
        id: `host-silent:${s.id}`,
        severity: "warn",
        kind: "host-silent",
        title: `${s.name} stopped reporting`,
        detail: s.lastSeenAt ? `No report for ${span(now, s.lastSeenAt)}` : "Never reported",
        source: hostSrc,
      });
    }

    if (s.outdated) {
      addHost({
        id: `daemon-outdated:${s.id}`,
        severity: "info",
        kind: "daemon-outdated",
        title: `${s.name}: daemon ${s.daemonVersion} is outdated`,
        detail: `Latest release ${s.latestDaemonVersion}`,
        source: hostSrc,
      });
    }

    if (sections.system?.ok) {
      for (const d of sections.system.disks) {
        if (d.totalBytes === 0 || isDiskImage(d)) continue;
        const pct = (d.usedBytes / d.totalBytes) * 100;
        if (pct > 85) {
          addHost({
            id: `disk:${s.id}:${d.mount}`,
            severity: pct > 95 ? "critical" : "warn",
            kind: "disk-full",
            title: `${s.name}: ${d.mount} is ${pct.toFixed(0)}% full`,
            detail: `${size(d.totalBytes - d.usedBytes)} free of ${size(d.totalBytes)}`,
            source: { ...hostSrc, href: at("/storage", "disk", volumeKey.host(s.id, d.mount)) },
          });
        }
      }
      // An installed GPU tool that fails (driver mismatch after a kernel update, card off the bus) would otherwise
      // just look like a host without a GPU.
      if (sections.system.gpuError) {
        addHost({
          id: `gpu-read:${s.id}`,
          severity: "info",
          kind: "gpu-read-failed",
          title: `${s.name}: GPU readings failed`,
          detail: sections.system.gpuError,
          source: hostSrc,
        });
      }
      // Only where a GPU total exists (dedicated VRAM); Apple Silicon's unified memory shows as host memory.
      for (const g of sections.system.gpus ?? []) {
        // By index too: identical cards share a name.
        if (g.memUsedBytes === null || !g.memTotalBytes) continue;
        const pct = (g.memUsedBytes / g.memTotalBytes) * 100;
        if (pct >= 95) {
          addHost({
            id: `gpu-mem:${s.id}:${g.index}`,
            severity: "warn",
            kind: "gpu-memory",
            title: `${s.name}: GPU ${g.index} (${g.name}) memory is ${pct.toFixed(0)}% full`,
            detail: `${(g.memUsedBytes / 1e9).toFixed(1)} of ${(g.memTotalBytes / 1e9).toFixed(1)} GB in use`,
            source: hostSrc,
          });
        }
      }
      const t = sections.system.piThrottled;
      if (t !== null && t !== 0) {
        const current = (t & 0xf) !== 0;
        addHost({
          id: `pi-throttled:${s.id}`,
          severity: current ? "warn" : "info",
          kind: "pi-throttled",
          title: `${s.name}: Raspberry Pi ${current ? "is throttled" : "was throttled since boot"}`,
          detail: `get_throttled = 0x${t.toString(16)}${t & 1 ? " (under-voltage)" : ""}`,
          source: hostSrc,
        });
      }
    }

    if (sections.projects?.ok) {
      // Branches and remotes belong to the repository, so its worktrees raise those items once.
      const repos = new Set<string>();
      for (const p of sections.projects.projects) {
        const src = {
          type: "project" as const,
          id: `${s.id}:${p.path}`,
          href: `/projects?host=${s.id}&path=${encodeURIComponent(p.path)}`,
        };
        const g = p.git;
        if (!g) continue;
        const repo = repoPath(p);
        const repoName = repo.split("/").filter(Boolean).at(-1) ?? p.name;
        // An agent's worktree has a random name: say which repository it is a copy of.
        const name = repo === p.path || repoName === p.name ? p.name : `${repoName} (copy ${p.name})`;
        if (isDirty(g) && agoDays(now, p.lastModified) > 3) {
          addHost({
            id: `dirty:${s.id}:${p.path}`,
            severity: "warn",
            kind: "uncommitted",
            title: `${name}: uncommitted changes older than 3 days`,
            detail: `${g.staged} staged, ${g.modified} modified, ${g.untracked} untracked on ${s.name}`,
            path: p.path,
            source: src,
          });
        }
        if (repos.has(repo)) continue;
        repos.add(repo);
        const repoSrc = {
          type: "project" as const,
          id: `${s.id}:${repo}`,
          href: `/projects?host=${s.id}&path=${encodeURIComponent(repo)}`,
        };
        if (g.unpushedBranches.length > 0) {
          addHost({
            id: `unpushed:${s.id}:${repo}`,
            severity: "info",
            kind: "unpushed",
            title: `${repoName}: ${g.unpushedBranches.length} branch(es) never pushed`,
            detail: g.unpushedBranches.slice(0, 5).join(", "),
            path: repo,
            source: repoSrc,
          });
        }
        if (g.remotes.length === 0 && g.head !== null) {
          addHost({
            id: `no-remote:${s.id}:${repo}`,
            severity: "info",
            kind: "no-remote",
            title: `${repoName} has no remote`,
            detail: `${repo} on ${s.name}`,
            path: repo,
            source: repoSrc,
          });
        }
      }
    }

    if (sections.agentQueue?.ok) {
      for (const j of sections.agentQueue.jobs) {
        const failed =
          !jobCancelled(j.state, j.exitCode) &&
          (j.state === "failed" || j.state === "error" || (j.exitCode !== null && j.exitCode !== 0));
        if (failed && j.finishedAt && agoDays(now, j.finishedAt) < 1) {
          addHost({
            id: `job-failed:${s.id}:${j.id}`,
            severity: "warn",
            kind: "agent-job-failed",
            title: `Agent job failed: ${j.title ?? `#${j.id}`}`,
            detail: `${j.project ?? "unknown project"}${j.branch ? ` @ ${j.branch}` : ""}, exit ${j.exitCode ?? "n/a"} on ${s.name}`,
            source: {
              type: "job",
              id: `${s.id}:${j.id}`,
              href: `/queue?${new URLSearchParams({ job: `${s.id}:${j.id}` })}`,
            },
          });
        }
      }
    }

    if (sections.llmThreads?.ok && sections.projects?.ok) {
      const dirty = sections.projects.projects.filter((p) => p.git && isDirty(p.git));
      for (const t of sections.llmThreads.recent) {
        if (t.archived || agoDays(now, t.updatedAt) < 1 || !t.project) continue;
        const proj = dirty.find(
          (p) => t.project === p.path || t.project === p.name || t.project?.startsWith(`${p.path}/`),
        );
        if (proj) {
          addHost({
            id: `stale-thread:${s.id}:${t.source}:${t.id}`,
            severity: "info",
            kind: "stale-thread",
            title: `Stale ${t.source} thread with uncommitted work: ${t.title ?? t.id}`,
            detail: `${proj.name} still has changes; thread idle ${agoDays(now, t.updatedAt).toFixed(0)} d`,
            path: proj.path,
            source: {
              type: "thread",
              id: `${s.id}:${t.id}`,
              href: `/projects?${new URLSearchParams({ host: s.id, path: proj.path })}`,
            },
          });
        }
      }
    }
  }

  const pve = snaps.proxmox;
  for (const g of pve?.guests ?? []) {
    if (g.status !== "running" && !g.template && input.guestsRunningYesterday.has(g.vmid)) {
      add({
        id: `guest-stopped:${g.vmid}`,
        severity: "warn",
        kind: "guest-stopped",
        title: `${g.name} (${g.vmid}) is ${g.status}, was running yesterday`,
        detail: `${g.type} on ${g.node}`,
        source: { type: "guest", id: String(g.vmid), href: `/homelab/guests/${g.vmid}` },
      });
    }
  }
  for (const d of pve?.storage ?? []) {
    const pct = d.total > 0 ? (d.used / d.total) * 100 : 0;
    if (pct <= 85 || input.ignoredVolumes?.has(volumeKey.pve(d.node, d.storage))) continue;
    add({
      id: `disk:pve:${d.node}:${d.storage}`,
      severity: pct > 95 ? "critical" : "warn",
      kind: "disk-full",
      title: `${d.storage} on ${d.node} is ${pct.toFixed(0)}% full`,
      detail: `${((d.total - d.used) / 1e9).toFixed(0)} GB free for containers and VMs`,
      source: {
        type: "integration",
        id: "proxmox",
        href: at("/storage", "disk", volumeKey.pve(d.node, d.storage)),
      },
    });
  }
  // A container that cannot write breaks in odd ways, and its updates fail. Proxmox does not know this for VMs (0 used).
  const tight = (pve?.guests ?? [])
    .flatMap((g) =>
      g.type === "lxc" && !g.template && g.maxdisk > 0 ? [{ ...g, pct: (g.disk / g.maxdisk) * 100 }] : [],
    )
    // A share alone misleads: 14% of a terabyte is plenty.
    .filter((g) => noRoom(g) || (g.pct > 85 && g.maxdisk - g.disk < 10e9))
    .toSorted((a, b) => b.pct - a.pct);
  const [worst] = tight;
  if (worst)
    add({
      id: "guest-disks",
      // The file system keeps 5% for the system, so programs find the disk full at about 95%.
      severity: worst.pct >= 94 ? "critical" : "warn",
      kind: "guest-disk-full",
      title:
        tight.length === 1
          ? `${worst.name} has little disk space left (${worst.pct.toFixed(0)}% full)`
          : `${tight.length} containers have little disk space left`,
      detail: tight.map((g) => `${g.name}: ${freeSpace(g)} free`).join(", "),
      parts: tight.map((g) => ({
        id: `guest-disk:${g.vmid}`,
        severity: g.pct >= 94 ? "critical" : "warn",
        title: `${g.name} is ${g.pct.toFixed(0)}% full`,
        detail: `${freeSpace(g)} free`,
      })),
      source:
        tight.length === 1
          ? { type: "guest", id: String(worst.vmid), href: `/homelab/guests/${worst.vmid}` }
          : { type: "integration", id: "proxmox", href: "/homelab" },
    });
  if (pve) backupItems(pve, now).forEach(add);

  // While the printer is unreachable its stored state is stale: no state items from an old reading.
  const p3dReachable = input.statuses.some((st) => st.id === "printer3d" && st.status === "ok");
  if (snaps.printer3d) printer3dItems(snaps.printer3d, now, p3dReachable).forEach(add);

  const opn = snaps.opnsense;
  if (opn?.firmware.updatesAvailable) {
    add({
      id: "opnsense-firmware",
      severity: opn.firmware.needsReboot ? "warn" : "info",
      kind: "firmware",
      title: "OPNsense firmware updates available",
      detail: opn.firmware.message ?? opn.firmware.status,
      source: { type: "integration", id: "opnsense", href: "/homelab#network" },
    });
  }
  for (const g of opn?.gateways ?? []) {
    if (/down|offline/i.test(g.status)) {
      add({
        id: `gateway:${g.name}`,
        severity: "critical",
        kind: "gateway-down",
        title: `Gateway ${g.name} is ${g.status}`,
        detail: `loss ${g.lossPercent ?? "?"}%`,
        source: { type: "integration", id: "opnsense", href: "/homelab#network" },
      });
    }
  }

  for (const d of snaps.tailscale?.devices ?? []) {
    if (d.keyExpiryDisabled || !d.keyExpiry) continue;
    const days = (Date.parse(d.keyExpiry) - now.getTime()) / DAY_MS;
    if (days < 14) {
      add({
        id: `ts-key:${d.id}`,
        severity: days < 3 ? "critical" : "warn",
        kind: "tailscale-key",
        title:
          days < 0
            ? `Tailscale key for ${d.hostname} has expired`
            : `Tailscale key for ${d.hostname} expires in ${Math.ceil(days)} d`,
        detail: `${days < 0 ? "Ended" : "Until"} ${d.keyExpiry.slice(0, 10)}`,
        hosts: input.hosts
          .filter(({ summary: s }) =>
            [s.name, s.info?.hostname ?? ""].some((n) => n !== "" && shortName(n) === shortName(d.hostname)),
          )
          .map((h) => h.summary.id),
        source: { type: "integration", id: "tailscale", href: `${at("/homelab", "device", d.id)}#tailscale` },
      });
    }
  }

  // Printer: low ink and error-severity state reasons. `-report` reasons (e.g. media-empty-report) never alert.
  const pr = snaps.printer;
  const prSrc = { type: "integration" as const, id: "printer", href: "/print" };
  for (const m of pr?.markers ?? []) {
    if (m.level === null || (m.level > (m.low ?? 0) && m.level > 10)) continue;
    add({
      id: `printer-ink:${m.name}`,
      severity: m.level <= (m.low ?? 0) ? "critical" : "warn",
      kind: "printer-ink",
      title: `Printer ${m.name} is at ${m.level}%`,
      detail: `${m.cartridge ? `Cartridge ${m.cartridge}. ` : ""}Last seen ${pr?.lastSeen}`,
      source: prSrc,
    });
  }
  for (const r of pr?.stateReasons ?? []) {
    if (r.severity !== "error") continue;
    add({
      id: `printer-reason:${r.keyword}`,
      severity: "warn",
      kind: "printer-state",
      title: `Printer: ${r.text.toLowerCase()}`,
      detail: `${r.keyword}-error, last seen ${pr?.lastSeen}`,
      source: prSrc,
    });
  }

  // A stale snapshot (forge unreachable) would keep alerting about runs that may long be done.
  const forgesOk = input.statuses.some((st) => st.id === "forges" && st.status === "ok");
  for (const f of snaps.forges?.forges ?? []) {
    // With all of them down the integration itself is the item.
    if (forgesOk && f.error)
      add({
        id: `forge-unread:${f.name}`,
        severity: "warn",
        kind: "integration-error",
        title: `${f.name} could not be read, so its CI is not checked`,
        detail: f.error,
        source: { type: "integration", id: "forges", href: at("/settings", "connection", "forges") },
      });
    for (const r of f.repos) {
      const src = { type: "repo" as const, id: r.fullName, href: at("/projects", "repo", `${f.name}:${r.fullName}`) };
      if (r.defaultBranchCi === "failure") {
        add({
          id: `ci:${f.name}:${r.fullName}`,
          severity: "critical",
          kind: "ci-failing",
          title: `CI failing on ${r.fullName}@${r.defaultBranch}`,
          detail: `${f.name}`,
          source: src,
        });
      }
      if (r.openPrs > 0) {
        add({
          id: `prs:${f.name}:${r.fullName}`,
          severity: "info",
          kind: "prs-waiting",
          title: `${r.openPrs} open PR(s) on ${r.fullName}`,
          detail: f.name,
          source: src,
        });
      }
    }
    if (forgesOk) ciQueueItems(f, now).forEach(add);
  }

  if (input.homelab) homelabItems(input.homelab).forEach(add);
  if (input.piUpdates) piUpdateItems(input.piUpdates).forEach(add);

  const k = snaps.k3s;
  // Only a machine that is silent as well is off: a cordoned node whose machine still reports has a broken k3s.
  const asleep = new Set(
    input.hosts
      .filter((h) => h.summary.asleep)
      .flatMap((h) => [h.summary.name, h.summary.info?.hostname ?? ""].map(shortName)),
  );
  for (const n of k?.nodes ?? []) {
    if (!n.ready && !asleep.has(shortName(n.name)))
      add({
        id: `k3s-node:${n.name}`,
        severity: "critical",
        kind: "k3s-node-not-ready",
        title: `k3s node ${n.name} is not ready`,
        detail: n.kubeletVersion,
        source: { type: "integration", id: "k3s", href: at("/cluster", "node", n.name) },
      });
  }
  for (const p of k?.notReadyPods ?? []) {
    add({
      id: `k3s-pod:${p.namespace}/${p.name}`,
      ...(p.workload ? { group: `k3s-workload:${p.namespace}/${p.workload}` } : {}),
      severity: "warn",
      kind: "k3s-pod-not-ready",
      title: `Pod ${p.namespace}/${p.name} is ${p.reason ?? p.phase}`,
      detail: `${p.restarts} restart(s) on ${p.node ?? "unscheduled"}`,
      source: { type: "integration", id: "k3s", href: at("/cluster", "pod", `${p.namespace}/${p.name}`) },
    });
  }

  for (const p of input.pairings ?? []) {
    add({
      id: `pairing:${p.id}`,
      // Waiting for the owner, but nothing is broken. alerts.ts pushes it all the same.
      severity: "warn",
      kind: "pairing-pending",
      title: `New machine waiting to pair: ${p.hostname}`,
      detail: `Compare code ${p.code} with the one shown on the machine, then approve or reject`,
      source: { type: "host", id: p.id, href: "/hosts?pairing=" + p.id },
    });
  }

  for (const st of input.statuses) {
    // Printers are switched off routinely: an unreachable one shows as off on its panel. Anything else (a refused key,
    // a server error, a reply that no longer parses after a firmware update) is still a fault worth raising.
    const offIsNormal = (st.id === "printer" || st.id === "printer3d") && UNREACHABLE.test(st.lastError ?? "");
    if (st.status === "error" && !offIsNormal) {
      add({
        id: `integration:${st.id}`,
        severity: "warn",
        kind: "integration-error",
        title: `${st.name} poll failing`,
        detail: st.lastError ?? "unknown error",
        source: { type: "integration", id: st.id, href: at("/settings", "connection", st.id) },
      });
    }
  }

  return sortAttention(items);
}

const BACKUPS_HREF = "/homelab#backups";
const UPDATES_HREF = "/homelab#updates";

type Pve = NonNullable<Snapshots["proxmox"]>;
function backupItems(pve: Pve, now: Date): AttentionItem[] {
  const out: AttentionItem[] = [];
  const source = { type: "integration" as const, id: "proxmox", href: BACKUPS_HREF };
  const b = pve.backups;
  const problems = pve.backupsError ? [pve.backupsError] : (b?.errors ?? []);
  if (problems.length > 0) {
    out.push({
      id: "backups-unreadable",
      severity: "warn",
      kind: "backups",
      title: b ? "Backup status is incomplete" : "Backup status could not be read",
      detail: problems.join("; "),
      source,
    });
  }
  // A snapshot from before backups were collected says nothing either way.
  if (!b) return out;
  const lastOk = b.guests.reduce<string | null>(
    (m, g) => (g.lastOkAt && (!m || g.lastOkAt > m) ? g.lastOkAt : m),
    null,
  );
  const since = lastOk ? `last successful backup ${lastOk.slice(0, 10)}` : "no successful backup in the task history";
  const names = new Map(pve.guests.map((g) => [g.vmid, g.name]));
  // One container has a page of its own; several are a list.
  const about = (guests: { vmid: number }[]) => {
    const [one, ...more] = guests;
    return one && more.length === 0
      ? { type: "guest" as const, id: String(one.vmid), href: `/homelab/guests/${one.vmid}` }
      : source;
  };
  // Unknown guests still count: a labelled possible false alarm beats silence while part of the history is unread.
  const stale = backupsWorstFirst(b.guests.filter((g) => !g.lastOkAt || agoDays(now, g.lastOkAt) > BACKUP_STALE_DAYS));
  const partial = b.guests.some((g) => !g.known) ? " (history incomplete)" : "";
  if (!b.jobs.some((j) => j.enabled)) {
    out.push({
      id: "backups-no-enabled-job",
      severity: "critical",
      kind: "backups",
      title: b.jobs.length === 0 ? "No backup job is configured" : "Backups are switched off",
      detail: `${stale.length} of ${b.guests.length} containers and VMs have no recent backup${partial}; ${since}`,
      source,
    });
  } else if (stale.length > 0) {
    const shown = stale.slice(0, 4).map((g) => names.get(g.vmid) ?? String(g.vmid));
    const more = andMore(stale.length, shown.length);
    out.push({
      id: "backups-stale",
      severity: "warn",
      kind: "backups",
      title: `${stale.length} ${stale.length === 1 ? "container or VM has" : "containers and VMs have"} no backup from the last ${BACKUP_STALE_DAYS} days`,
      detail: `${shown.join(", ")}${more}${partial}`,
      source: about(stale),
    });
  }
  // A guest's own recent failed attempt, even when a later backup on its node (of another guest) succeeded. Older
  // failures are the stale item's business.
  const failed = backupsWorstFirst(
    b.guests.filter((g) => g.lastAttempt && !g.lastAttempt.ok && agoDays(now, g.lastAttempt.at) <= BACKUP_STALE_DAYS),
  );
  if (failed.length > 0) {
    const shown = failed.slice(0, 4).map((g) => names.get(g.vmid) ?? String(g.vmid));
    const more = andMore(failed.length, shown.length);
    out.push({
      id: "backups-guest-failed",
      severity: "warn",
      kind: "backups",
      title: `The last backup of ${failed.length} ${failed.length === 1 ? "container or VM" : "containers and VMs"} failed`,
      detail: `${shown.join(", ")}${more}${partial}`,
      source: about(failed),
    });
  }
  for (const r of b.lastRuns.filter((x) => !x.ok)) {
    out.push({
      id: `backups-run-failed:${r.node}:${r.upid}`,
      severity: "warn",
      kind: "backups",
      title: `The last backup run on ${r.node} failed`,
      detail: `${r.status}, finished ${r.endedAt.slice(0, 16).replace("T", " ")} UTC`,
      source,
    });
  }
  return out;
}

/** Most severe first, then by title. */
export const sortAttention = (items: AttentionItem[]): AttentionItem[] =>
  items.toSorted((a, b) => rank[a.severity] - rank[b.severity] || a.title.localeCompare(b.title));

// Connection failures (including a socket closed mid-request) and the abort-signal timeout: the host did not
// answer at all (switched off). DNS and TLS
// failures are not in here: they mean a wrong name or certificate, which should be seen.
const UNREACHABLE =
  /ECONNREFUSED|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|aborted due to timeout|TimeoutError/i;
const PRINTER3D_PAUSE_MIN = 10;
// A finished print stays an item this long (or until the next print starts), long enough to reach the phone.
const PRINTER3D_FINISHED_MS = 2 * 3_600_000;

function printer3dItems(p: NonNullable<Snapshots["printer3d"]>, now: Date, reachable: boolean): AttentionItem[] {
  const source = { type: "integration" as const, id: "printer3d", href: "/print#printer3d" };
  const job = p.job;
  const what = job ? `${job.name}, ${Math.round(job.progress)}%` : "no job loaded";
  const out: AttentionItem[] = [];
  if (reachable && (p.state === "error" || p.state === "attention")) {
    out.push({
      id: `printer3d-${p.state}:${job?.id ?? "none"}`,
      severity: "critical",
      kind: "printer3d-attention",
      title: p.state === "error" ? "3D printer reports an error" : "3D printer needs attention",
      detail: what,
      source,
    });
  }
  if (reachable && p.state === "paused" && p.pausedSince) {
    const min = Math.floor((now.getTime() - Date.parse(p.pausedSince)) / MIN_MS);
    if (min >= PRINTER3D_PAUSE_MIN) {
      out.push({
        id: `printer3d-paused:${job?.id ?? "none"}`,
        severity: "warn",
        kind: "printer3d-paused",
        title: "3D print paused",
        detail: `${what}; paused for ${min} min`,
        source,
      });
    }
  }
  // From the history rather than the live state: FINISHED may last less than one poll, or end while off.
  const last = p.history[0];
  if (
    last?.result === "finished" &&
    now.getTime() - Date.parse(last.endedAt) < PRINTER3D_FINISHED_MS &&
    p.state !== "printing"
  ) {
    out.push({
      id: `printer3d-finished:${last.id}:${last.endedAt}`,
      severity: "info",
      kind: "printer3d-finished",
      title: `3D print finished: ${last.name}`,
      detail: `Printed in ${Math.round(last.durationSec / 60)} min. Let the bed cool, then take the parts off.`,
      source,
    });
  }
  return out;
}

type ForgeData = NonNullable<Snapshots["forges"]>["forges"][number];

// One item per repo and kind, naming the oldest run and counting the others over the same threshold.
function ciQueueItems(f: ForgeData, now: Date): AttentionItem[] {
  type Run = ForgeData["runs"][number];
  const rules: {
    kind: string;
    verb: string;
    runs: (r: Run) => boolean;
    since: (r: Run) => string | null | undefined;
    warnMin: number;
    criticalMin: number;
  }[] = [
    {
      kind: "ci-queued-long",
      verb: "queued",
      runs: waitsForRunner,
      since: (r) => r.queuedAt,
      warnMin: CI_QUEUED_WARN_MIN,
      criticalMin: CI_QUEUED_CRITICAL_MIN,
    },
    {
      kind: "ci-running-long",
      verb: "running",
      runs: (r) => r.status === "running",
      since: (r) => r.startedAt,
      warnMin: CI_RUNNING_WARN_MIN,
      criticalMin: Infinity,
    },
  ];
  const out: AttentionItem[] = [];
  for (const [repo, runs] of Map.groupBy(f.runs, (r) => r.repo)) {
    const source = { type: "repo" as const, id: repo, href: at("/projects", "repo", `${f.name}:${repo}`) };
    for (const rule of rules) {
      const over = runs
        .filter(rule.runs)
        .flatMap((run) => {
          const t = Date.parse(rule.since(run) ?? "");
          return Number.isNaN(t) ? [] : [{ run, min: Math.floor((now.getTime() - t) / MIN_MS) }];
        })
        .filter((x) => x.min >= rule.warnMin)
        .toSorted((a, b) => b.min - a.min);
      const oldest = over[0];
      if (!oldest) continue;
      out.push({
        id: `${rule.kind}:${f.name}:${repo}`,
        severity: oldest.min >= rule.criticalMin ? "critical" : "warn",
        kind: rule.kind,
        title: `${repo}: CI run ${rule.verb} ${oldest.min} min${over.length > 1 ? ` (+${over.length - 1} more)` : ""}`,
        detail: oldest.run.branch ? `${f.name}, branch ${oldest.run.branch}` : f.name,
        source,
      });
    }
  }
  return out;
}

const FINDING_TITLES: Record<Finding["kind"], (n: number) => string> = {
  open: (n) => `${n} sites have no access list`,
  "dead-route": (n) => `${n} sites point at nothing`,
  privileged: (n) => `${n} containers are privileged`,
  identity: (n) => `${n} containers do not follow the address plan`,
  autostart: (n) => `${n} containers do not start at boot`,
  service: (n) => `${n} security services are stopped on the firewall`,
  host: (n) => `${n} security notices on your machines`,
};

const PI_UPDATES_HREF = "/cluster#updates";

function piUpdateItems(pis: PiUpdate[]): AttentionItem[] {
  const items: AttentionItem[] = pis
    .filter((p) => p.job?.state === "failed")
    .map((p) => ({
      id: `pi-update-failed:${p.hostId}`,
      severity: "warn",
      kind: "pi-update-failed",
      title: `${p.name}: installing updates failed`,
      detail: "The log on the Cluster page says why. Updating again first finishes anything that was cut off.",
      host: { id: p.hostId, name: p.name },
      source: { type: "integration", id: "daemons", href: PI_UPDATES_HREF },
    }));
  // What a sleeping Pi reported before it went off cannot be acted on now, and one that is already on its way is in hand.
  const open = pis.flatMap((p) =>
    p.check?.ok &&
    p.check.security > 0 &&
    !p.asleep &&
    !(p.job?.state === "running" || (p.job?.state === "waiting" && !p.blocked))
      ? [{ hostId: p.hostId, name: p.name, security: p.check.security }]
      : [],
  );
  if (open.length > 0)
    items.push({
      id: "pi-security-updates",
      severity: "warn",
      kind: "pi-security-updates",
      title: `Security updates waiting on ${open.length === 1 ? open[0]?.name : plural(open.length, "Raspberry Pi")}`,
      detail: open
        .toSorted((a, b) => b.security - a.security)
        .map((p) => `${p.name} (${p.security})`)
        .join(", "),
      hosts: open.map((p) => p.hostId),
      source: { type: "integration", id: "daemons", href: PI_UPDATES_HREF },
    });
  return items;
}

// One item per kind: a list of fifteen open sites belongs on the Security tab, not in the attention list.
function homelabItems({ updates, findings }: Pick<HomelabView, "updates" | "findings">): AttentionItem[] {
  const items: AttentionItem[] = [];
  const names = (l: string[]) => l.slice(0, 3).join(", ") + andMore(l.length, 3);
  for (const [kind, title] of Object.entries(FINDING_TITLES)) {
    const open = findings.filter((f) => f.kind === kind && !f.acknowledged);
    const [first] = open;
    if (!first) continue;
    items.push({
      id: `homelab:${kind}`,
      severity: open.some((f) => f.severity === "warn") ? "warn" : "info",
      kind: `homelab-${kind}`,
      title: open.length === 1 ? first.title : title(open.length),
      detail: open.length === 1 ? first.detail : names([...new Set(open.map((f) => f.subject))]),
      parts: open.map((f) => ({ id: f.key, severity: f.severity, title: f.title, detail: f.detail })),
      source: {
        type: "integration",
        id: kind === "open" || kind === "dead-route" ? "opnsense" : kind === "host" ? "daemons" : "proxmox",
        // Opens the notice itself, or the group when there are more.
        href: `/homelab?show=${kind}#security`,
      },
    });
  }
  const security = updates.guests.filter((g) => (g.os?.security ?? 0) > 0);
  if (security.length > 0)
    items.push({
      id: "homelab:security-updates",
      severity: "warn",
      kind: "guest-security-updates",
      title: `Security updates waiting in ${plural(security.length, "container")}`,
      detail: names(
        security
          .toSorted((a, b) => (b.os?.security ?? 0) - (a.os?.security ?? 0))
          .map((g) => `${g.name} (${g.os?.security})`),
      ),
      source: { type: "integration", id: "proxmox", href: UPDATES_HREF },
    });
  const apps = updates.guests.filter((g) => g.appUpdate);
  if (apps.length > 0)
    items.push({
      id: "homelab:app-updates",
      severity: "info",
      kind: "guest-app-updates",
      title: `${plural(apps.length, "app")} can be updated`,
      detail: names(apps.map((g) => `${g.name} to ${g.latest?.version}`)),
      source: { type: "integration", id: "proxmox", href: UPDATES_HREF },
    });
  for (const u of updates.unchecked)
    items.push({
      id: `homelab:unchecked:${u.node}`,
      severity: "info",
      kind: "guest-updates-unchecked",
      title: `Updates on ${u.node} are not checked`,
      detail: `${plural(u.guests, "running container")}. ${u.reason}`,
      source: { type: "integration", id: "proxmox", href: UPDATES_HREF },
    });
  return items;
}
