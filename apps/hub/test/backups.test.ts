import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { IntegrationSnapshot, ProxmoxSnapshot } from "@overwatch/protocol";
import { computeAttention, DAY_MS } from "../src/attention.ts";
import {
  collectBackups,
  parseVzdumpLog,
  succeeded,
  summariseGuests,
  type LogCache,
} from "../src/integrations/proxmox/backups.ts";
import type { HttpClient } from "../src/http.ts";

const now = new Date("2026-12-17T12:00:00Z");
const sec = (iso: string) => Date.parse(iso) / 1000;

describe("parseVzdumpLog", () => {
  it("reads the storage and finished and failed guests, the last line per guest winning", () => {
    expect(
      parseVzdumpLog([
        "INFO: starting new backup job: vzdump 100 101 102 --mode snapshot --storage backup-nas --compress zstd",
        "INFO: Starting Backup of VM 100 (lxc)",
        "INFO: Finished Backup of VM 100 (00:00:03)",
        "INFO: Starting Backup of VM 101 (qemu)",
        "ERROR: Backup of VM 101 failed - unable to open file",
        "INFO: Starting Backup of VM 102 (lxc)",
        "INFO: Backup job finished with errors",
      ]),
    ).toEqual({
      storage: "backup-nas",
      results: [
        { vmid: 100, ok: true },
        { vmid: 101, ok: false },
      ],
    });
    expect(parseVzdumpLog(["INFO: starting new backup job: vzdump 614 --mode snapshot"]).storage).toBeNull();
  });

  it("counts a run that finished with warnings as a backup", () => {
    expect(["OK", "WARNINGS: 2"].map(succeeded)).toEqual([true, true]);
    expect(["job errors", "unexpected status", undefined].map(succeeded)).toEqual([false, false, false]);
  });
});

describe("summariseGuests", () => {
  it("keeps the newest success, its storage and the newest attempt per guest, whatever the input order", () => {
    const s = summariseGuests([
      { endtime: sec("2026-12-10T03:00:00Z"), log: { storage: "local", results: [{ vmid: 1, ok: false }] } },
      {
        endtime: sec("2026-12-01T03:00:00Z"),
        log: {
          storage: "backup-nas",
          results: [
            { vmid: 1, ok: true },
            { vmid: 2, ok: true },
          ],
        },
      },
    ]);
    expect(s.get(1)).toEqual({
      lastOkAt: "2026-12-01T03:00:00.000Z",
      lastOkStorage: "backup-nas",
      lastAttempt: { at: "2026-12-10T03:00:00.000Z", ok: false },
    });
    expect(s.get(2)?.lastOkAt).toBe("2026-12-01T03:00:00.000Z");
  });
});

/** A read-only HttpClient answering from a path → body table; an `Error` value makes that path fail. */
function stub(routes: Record<string, unknown>): HttpClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    baseUrl: "https://pve.test/api2/json",
    urlFor: (spec) => `https://pve.test/api2/json${spec.path}`,
    get: async (path, schema) => {
      calls.push(path);
      const body = routes[path];
      if (body === undefined) throw new Error(`unexpected ${path}`);
      if (body instanceof Error) throw body;
      return schema.parse(body);
    },
    request: async () => {
      throw new Error("only get is used");
    },
    getText: async () => {
      throw new Error("only get is used");
    },
  };
}
const up = (...nodes: string[]) => nodes.map((node) => ({ node, online: true }));
const log = (...t: string[]) => ({ data: t.map((x) => ({ t: x })) });
const task = (upid: string, id: string, end: string | null, status?: string) => ({
  upid,
  id,
  starttime: sec(end ?? "2026-12-17T11:00:00Z") - 60,
  ...(end ? { endtime: sec(end) } : {}),
  ...(status ? { status } : {}),
});

const routes = {
  "/cluster/backup": {
    data: [
      { id: "nightly", enabled: 0, schedule: "03:00", storage: "backup-nas", "next-run": sec("2026-12-18T03:00:00Z") },
      { id: "weekly", schedule: "sun 02:00", storage: "local" },
    ],
  },
  "/cluster/backup/nightly/included_volumes": { data: { children: [{ id: 100 }, { id: 101 }] } },
  "/cluster/backup/weekly/included_volumes": { data: { children: [{ id: "102" }] } },
  "/nodes/pve/tasks": {
    data: [
      task("UPID:job2", "", "2026-12-15T03:20:00Z", "job errors"),
      task("UPID:one", "102", "2026-12-16T02:01:00Z", "WARNINGS: 1"),
      task("UPID:job1", "", "2026-12-01T03:30:00Z", "OK"),
      task("UPID:running", "", null),
    ],
  },
  "/nodes/pve/tasks/UPID%3Ajob2/log": log(
    "INFO: starting new backup job: vzdump 100 101 --storage backup-nas",
    "INFO: Finished Backup of VM 100 (00:01:00)",
    "ERROR: Backup of VM 101 failed - disk full",
  ),
  "/nodes/pve/tasks/UPID%3Ajob1/log": log(
    "INFO: starting new backup job: vzdump 100 101 --storage backup-nas",
    "INFO: Finished Backup of VM 100 (00:01:00)",
    "INFO: Finished Backup of VM 101 (00:02:00)",
  ),
  // A guest's own backup whose log has no result line still counts by the task's status.
  "/nodes/pve/tasks/UPID%3Aone/log": log("INFO: starting new backup job: vzdump 102 --mode snapshot"),
};

describe("collectBackups", () => {
  it("does not let one container's good backup hide a job that failed on others", async () => {
    const tasks = (at: string) => ({
      ...routes,
      "/nodes/pve/tasks": {
        data: [task("UPID:job2", "", "2026-12-15T03:20:00Z", "job errors"), task("UPID:one", "102", at, "OK")],
      },
    });
    const last = async (at: string) =>
      (await collectBackups(stub(tasks(at)), up("pve"), [100, 101, 102], new Map())).lastRuns.map((r) => r.upid);
    expect(await last("2026-12-16T02:01:00Z")).toEqual(["UPID:job2"]);
    expect(await last("2026-12-30T02:01:00Z")).toEqual(["UPID:one"]); // long ago: the job no longer runs like that
  });

  it("resolves jobs, job state per guest, results with storage, and the last run per node", async () => {
    const b = await collectBackups(stub(routes), up("pve"), [100, 101, 102, 103], new Map());
    expect(b.jobs).toEqual([
      {
        id: "nightly",
        enabled: false,
        schedule: "03:00",
        storage: "backup-nas",
        nextRunAt: "2026-12-18T03:00:00.000Z",
        vmids: [100, 101],
        ownPick: false,
        node: null,
      },
      {
        id: "weekly",
        enabled: true,
        schedule: "sun 02:00",
        storage: "local",
        nextRunAt: null,
        vmids: [102],
        ownPick: false,
        node: null,
      },
    ]);
    expect(b.guests).toEqual([
      {
        vmid: 100,
        lastOkAt: "2026-12-15T03:20:00.000Z",
        lastOkStorage: "backup-nas",
        lastAttempt: { at: "2026-12-15T03:20:00.000Z", ok: true },
        job: "disabled",
        known: true,
      },
      {
        vmid: 101,
        lastOkAt: "2026-12-01T03:30:00.000Z",
        lastOkStorage: "backup-nas",
        lastAttempt: { at: "2026-12-15T03:20:00.000Z", ok: false },
        job: "disabled",
        known: true,
      },
      {
        vmid: 102,
        lastOkAt: "2026-12-16T02:01:00.000Z",
        lastOkStorage: null,
        lastAttempt: { at: "2026-12-16T02:01:00.000Z", ok: true },
        job: "enabled",
        known: true,
      },
      { vmid: 103, lastOkAt: null, lastOkStorage: null, lastAttempt: null, job: "none", known: true },
    ]);
    expect(b.historySince).toBe("2026-12-01T03:29:00.000Z");
    // One guest's good backup a day later does not make up for a job that failed on another.
    expect(b.lastRuns).toEqual([
      { node: "pve", upid: "UPID:job2", ok: false, status: "job errors", endedAt: "2026-12-15T03:20:00.000Z" },
    ]);
    expect(b.errors).toEqual([]);
  });

  it("does not count a backup that was streamed to another program: Proxmox kept no copy", async () => {
    const streamed = {
      ...routes,
      "/nodes/pve/tasks/UPID%3Aone/log": log(
        "INFO: starting new backup job: vzdump 102 --mode snapshot",
        "INFO: sending archive to stdout",
        "INFO: Finished Backup of VM 102 (00:00:03)",
      ),
    };
    const b = await collectBackups(stub(streamed), up("pve"), [102], new Map());
    expect(b.guests[0]).toMatchObject({ vmid: 102, lastOkAt: null, lastAttempt: null, known: true });
    // It is the newest task, but the failed job before it must stay visible.
    expect(b.lastRuns.map((r) => [r.upid, r.ok])).toEqual([["UPID:job2", false]]);
  });

  it("fetches each finished log once and never a running task's", async () => {
    const cache: LogCache = new Map();
    const first = stub(routes);
    await collectBackups(first, up("pve"), [100], cache);
    const second = stub(routes);
    await collectBackups(second, up("pve"), [100], cache);
    expect(first.calls.filter((p) => p.endsWith("/log")).toSorted()).toEqual([
      "/nodes/pve/tasks/UPID%3Ajob1/log",
      "/nodes/pve/tasks/UPID%3Ajob2/log",
      "/nodes/pve/tasks/UPID%3Aone/log",
    ]);
    expect(second.calls.filter((p) => p.endsWith("/log"))).toEqual([]);
  });

  it("keeps going when a node, a job's guest list or a log fails, and says what is missing", async () => {
    const cache: LogCache = new Map();
    const b = await collectBackups(
      stub({
        ...routes,
        "/cluster/backup/weekly/included_volumes": new Error("HTTP 500"),
        "/nodes/pve/tasks/UPID%3Ajob2/log": new Error("log rotated"),
        "/nodes/dell/tasks": new Error("HTTP 595 no route to host"),
      }),
      up("pve", "dell"),
      [100, 102, 300],
      cache,
    );
    expect(b.errors).toEqual([
      "1 backup task log could not be read",
      "backup tasks on dell: HTTP 595 no route to host",
      "guests of job weekly: HTTP 500",
    ]);
    // job2's log is not cached, so the next poll tries it again; meanwhile pve's guests and the guest on the unread
    // node are marked unknown rather than unbacked, and a guest outside the enabled jobs has an unknown job.
    expect(cache.has("UPID:job2")).toBe(false);
    expect(b.guests.map((x) => [x.vmid, x.known, x.job])).toEqual([
      [100, false, "unknown"],
      [102, false, "unknown"],
      [300, false, "unknown"],
    ]);
  });

  it("reports the newest run per node, so a failure on one node is not hidden by another", async () => {
    const b = await collectBackups(
      stub({
        ...routes,
        "/nodes/pve/tasks": { data: [task("UPID:job1", "", "2026-12-01T03:30:00Z", "OK")] },
        "/nodes/dell/tasks": { data: [task("UPID:dell", "200", "2026-12-16T03:10:00Z", "job errors")] },
        "/nodes/dell/tasks/UPID%3Adell/log": log("ERROR: Backup of VM 200 failed - storage offline"),
      }),
      up("pve", "dell"),
      [200],
      new Map(),
    );
    // dell's only guest makes its job run carry id 200; its failure still counts as the node's last run.
    expect(b.lastRuns.map((r) => [r.node, r.ok])).toEqual([
      ["pve", true],
      ["dell", false],
    ]);
    expect(b.guests[0]).toMatchObject({ lastOkAt: null, lastAttempt: { ok: false }, known: true });
  });

  it("marks every guest unknown while a node is offline (backups may have run there), and prunes unlisted logs", async () => {
    const cache: LogCache = new Map([["UPID:gone", { storage: null, results: [] }]]);
    const b = await collectBackups(stub(routes), [...up("pve"), { node: "dell", online: false }], [100, 200], cache);
    expect(b.guests.map((x) => [x.vmid, x.known, x.lastOkAt])).toEqual([
      [100, false, "2026-12-15T03:20:00.000Z"],
      [200, false, null],
    ]);
    expect(b.errors).toEqual(["backup tasks on dell: node offline"]);
    expect(cache.has("UPID:gone")).toBe(false);
    expect(cache.has("UPID:job1")).toBe(true);
  });

  it("fails as a whole only when the job list cannot be read", async () => {
    await expect(
      collectBackups(stub({ "/cluster/backup": new Error("HTTP 403") }), up("pve"), [], new Map()),
    ).rejects.toThrow("HTTP 403");
  });
});

type Snap = z.infer<typeof ProxmoxSnapshot>;
const guest = (vmid: number, name: string): Snap["guests"][number] => ({
  vmid,
  type: "lxc",
  name,
  node: "pve",
  status: "running",
  template: false,
  cpu: 0,
  maxcpu: 1,
  mem: 0,
  maxmem: 1,
  disk: 0,
  maxdisk: 1,
  netin: 0,
  netout: 0,
  uptime: 0,
  tags: [],
});
const ago = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
const attention = (extra: Pick<Snap, "backups" | "backupsError">) => {
  const snapshots: IntegrationSnapshot[] = [
    {
      id: "proxmox",
      data: {
        nodes: [],
        storage: [],
        tasks: [],
        nextId: null,
        guests: [guest(100, "grafana"), guest(101, "immich"), guest(102, "forgejo")],
        ...extra,
      },
    },
  ];
  return computeAttention({ now, hosts: [], snapshots, statuses: [], guestsRunningYesterday: new Set() }).filter(
    (i) => i.kind === "backups",
  );
};
const job = (enabled: boolean) => ({
  id: "j",
  enabled,
  schedule: "03:00",
  storage: "backup-nas",
  nextRunAt: null,
  vmids: [100],
  ownPick: false,
  node: null,
});
const g = (vmid: number, lastOkAt: string | null) => ({
  vmid,
  lastOkAt,
  lastOkStorage: null,
  lastAttempt: null,
  job: "enabled" as const,
  known: true,
});
const run = (node: string, ok: boolean) => ({
  node,
  upid: `UPID:${node}`,
  ok,
  status: ok ? "OK" : "job errors",
  endedAt: ago(1),
});
const backups = (o: Partial<NonNullable<Snap["backups"]>> = {}): NonNullable<Snap["backups"]> => ({
  jobs: [job(true)],
  guests: [g(100, ago(1)), g(101, ago(2)), g(102, ago(6))],
  historySince: ago(90),
  lastRuns: [run("pve", true)],
  errors: [],
  ...o,
});

describe("backup attention", () => {
  it("says once that backups are off, with how many are without one, and each node's failed run", () => {
    const items = attention({
      backups: backups({
        jobs: [job(false), job(false)],
        guests: [g(100, ago(1)), g(101, ago(30)), g(102, null)],
        lastRuns: [run("pve", false), run("dell", true)],
      }),
    });
    expect(items.map((i) => [i.id, i.severity])).toEqual([
      ["backups-no-enabled-job", "critical"],
      ["backups-run-failed:pve:UPID:pve", "warn"],
    ]);
    expect(items[0]?.title).toBe("Backups are switched off");
    expect(items[0]?.detail).toContain("2 of 3 containers and VMs have no recent backup");
    expect(items[0]?.detail).toContain(`last successful backup ${ago(1).slice(0, 10)}`);
    expect(items[1]?.title).toBe("The last backup run on pve failed");
    expect(items.every((i) => i.source.href === "/homelab#backups")).toBe(true);
  });

  it("lists the guests without a recent backup once, worst first, while a job is on", () => {
    const items = attention({ backups: backups({ guests: [g(100, ago(1)), g(101, ago(30)), g(102, null)] }) });
    expect(items.map((i) => [i.id, i.severity, i.title, i.detail])).toEqual([
      ["backups-stale", "warn", "2 containers and VMs have no backup from the last 7 days", "forgejo, immich"],
    ]);
  });

  it("still counts unknown guests as stale, marked as possibly incomplete, so an unread node never silences it", () => {
    const items = attention({
      backups: backups({
        guests: [g(100, null), { ...g(101, null), known: false }],
        errors: ["backup tasks on dell: node offline"],
      }),
    });
    expect(items.map((i) => [i.id, i.title, i.detail]).toSorted()).toEqual([
      [
        "backups-stale",
        "2 containers and VMs have no backup from the last 7 days",
        "grafana, immich (history incomplete)",
      ],
      ["backups-unreadable", "Backup status is incomplete", "backup tasks on dell: node offline"],
    ]);
  });

  it("flags a guest whose own last attempt failed, even after a later backup on its node succeeded", () => {
    const failedAt = { at: ago(1), ok: false };
    const items = attention({
      backups: backups({ guests: [{ ...g(100, ago(2)), lastAttempt: failedAt }, g(101, ago(1)), g(102, ago(1))] }),
    });
    expect(items.map((i) => [i.id, i.title, i.detail])).toEqual([
      ["backups-guest-failed", "The last backup of 1 container or VM failed", "grafana"],
    ]);
    // One container: its own page, not the list.
    expect(items[0]?.source.href).toBe("/homelab/guests/100");
    // A failure older than the stale window is left to the stale item.
    const old = attention({
      backups: backups({ guests: [{ ...g(100, ago(2)), lastAttempt: { at: ago(30), ok: false } }] }),
    });
    expect(old).toEqual([]);
    const partial = attention({
      backups: backups({
        guests: [{ ...g(100, ago(2)), lastAttempt: failedAt, known: false }],
        errors: ["backup tasks on dell: node offline"],
      }),
    });
    expect(partial.find((i) => i.id === "backups-guest-failed")?.detail).toBe("grafana (history incomplete)");
  });

  it("is quiet when an enabled job keeps every guest fresh", () => {
    expect(attention({ backups: backups() })).toEqual([]);
  });

  it("warns when backup status is missing or incomplete, but not for a snapshot from before it existed", () => {
    expect(attention({ backupsError: "HTTP 403" }).map((i) => [i.title, i.detail])).toEqual([
      ["Backup status could not be read", "HTTP 403"],
    ]);
    expect(attention({ backups: backups({ errors: ["backup tasks on dell: timeout"] }) })[0]?.title).toBe(
      "Backup status is incomplete",
    );
    expect(attention({})).toEqual([]);
  });

  it("says when no job exists at all", () => {
    expect(attention({ backups: backups({ jobs: [], guests: [], lastRuns: [] }) })[0]?.title).toBe(
      "No backup job is configured",
    );
  });
});
