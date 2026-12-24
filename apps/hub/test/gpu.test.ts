import { describe, expect, it } from "vitest";
import type { DaemonReport } from "@overwatch/protocol";
import { computeAttention } from "../src/attention.ts";
import { deriveMetrics } from "../src/integrations/daemons/ingest.ts";
import { enrolHost, gpuSummary, hostDetail, listHosts } from "../src/integrations/daemons/hosts.ts";
import { writeSamples } from "../src/metrics.ts";
import { makeApp } from "./helpers.ts";

const now = new Date("2026-12-18T12:00:00Z");
type Gpu = NonNullable<Extract<NonNullable<DaemonReport["system"]>, { ok: true }>["gpus"]>[number];
const gpu = (o: Partial<Gpu> = {}): Gpu => ({
  index: 0,
  name: "RTX 4090",
  utilPercent: 50,
  memUsedBytes: 12e9,
  memTotalBytes: 24e9,
  tempC: 60,
  ...o,
});
const report = (gpus?: Gpu[]): DaemonReport => ({
  protocol: 1,
  sentAt: now.toISOString(),
  host: {
    hostname: "greatbay",
    os: "linux",
    osVersion: "12",
    kernel: "6.6",
    arch: "x86_64",
    model: null,
    cpuCount: 8,
    memTotalBytes: 32e9,
    bootTime: "2026-12-01T00:00:00Z",
    daemonVersion: "0.1.4",
    roles: [],
  },
  system: {
    ok: true,
    cpuPercent: 10,
    perCorePercent: [10],
    load: [0.1, 0.1, 0.1],
    memUsedBytes: 8e9,
    swapUsedBytes: 0,
    swapTotalBytes: 0,
    disks: [],
    net: [],
    temperaturesC: [],
    topProcesses: [],
    piThrottled: null,
    ...(gpus ? { gpus } : {}),
  },
});

describe("GPU metrics", () => {
  it("summarises the busiest GPU and the fullest GPU memory that has a total", () => {
    expect(gpuSummary([gpu({ utilPercent: 20 }), gpu({ utilPercent: 96, memUsedBytes: 23e9, tempC: 81 })])).toEqual({
      util: 96,
      mem: (23 / 24) * 100,
      temp: 81,
    });
    // Apple Silicon: no separate VRAM total, so no memory percentage.
    expect(gpuSummary([gpu({ memTotalBytes: null, utilPercent: null, tempC: null })])).toEqual({
      util: null,
      mem: null,
      temp: null,
    });
    expect(gpuSummary(undefined)).toEqual({ util: null, mem: null, temp: null });
  });

  it("stores GPU series only for hosts that report a GPU", () => {
    const series = (r: DaemonReport) => deriveMetrics("h", r, now.getTime(), null).map((s) => s.series);
    expect(series(report([gpu()]))).toEqual(expect.arrayContaining(["host.gpu", "host.gpu.mem", "host.gpu.temp"]));
    expect(series(report())).not.toContain("host.gpu");
  });

  it("shows the current GPU and 24 h peaks per host from stored metrics", async () => {
    const { db } = await makeApp();
    const { hostId } = enrolHost(db, { name: "greatbay", roles: [], executor: false }, now);
    const at = (h: number) => now.getTime() - h * 3_600_000;
    writeSamples(
      db,
      [
        { series: "host.cpu", scope: hostId, ts: at(2), value: 93 },
        { series: "host.cpu", scope: hostId, ts: at(1), value: 12 },
        { series: "host.gpu", scope: hostId, ts: at(3), value: 96 },
        // Older than 24 h: not a peak any more.
        { series: "host.mem", scope: hostId, ts: at(30), value: 99 },
        { series: "host.mem", scope: hostId, ts: at(1), value: 40 },
      ],
      now.getTime(),
    );
    const summary = listHosts(db, now, undefined, { peaks: true }).find((h) => h.row.id === hostId)?.summary;
    expect(summary?.peaks).toEqual({ cpu: 93, mem: 40, gpu: 96 });
    // Other views skip the query.
    expect(listHosts(db, now).find((h) => h.row.id === hostId)?.summary.peaks).toEqual({
      cpu: null,
      mem: null,
      gpu: null,
    });
    expect(hostDetail(db, hostId, now)?.host.peaks).toEqual({ cpu: 93, mem: 40, gpu: 96 });
  });

  it("flags GPU memory at 95 % or more, only where a total is known", () => {
    const hostWith = (gpus: Gpu[]) => {
      const r = report(gpus);
      return {
        summary: {
          id: "g",
          name: "greatbay",
          roles: [],
          executor: false,
          createdAt: now.toISOString(),
          lastSeenAt: now.toISOString(),
          online: true,
          info: null,
          cpuPercent: 10,
          memUsedBytes: 1,
          memTotalBytes: 2,
          diskMaxPercent: null,
          diskMaxMount: null,
          gpuPercent: 50,
          gpuMemPercent: null,
          peaks: { cpu: null, mem: null, gpu: null },
          piThrottled: null,
          asleep: false,
          daemonVersion: null,
          latestDaemonVersion: null,
          outdated: false,
          updateRequested: false,
        },
        sections: {
          host: r.host,
          system: r.system ?? null,
          ignoredDisks: [],
          projects: null,
          agentQueue: null,
          llmThreads: null,
          skills: null,
          agentConfig: null,
          terminals: null,
          tailscale: null,
          containers: null,
          executorCatalog: null,
          guestUpdates: null,
          security: null,
        },
      };
    };
    const items = (gpus: Gpu[]) =>
      computeAttention({ now, hosts: [hostWith(gpus)], snapshots: [], statuses: [], guestsRunningYesterday: new Set() })
        .filter((i) => i.kind === "gpu-memory")
        .map((i) => i.title);
    expect(items([gpu({ memUsedBytes: 23.5e9 })])).toEqual(["greatbay: GPU 0 (RTX 4090) memory is 98% full"]);
    // Two identical cards stay two items.
    expect(items([gpu({ memUsedBytes: 23.5e9 }), gpu({ index: 1, memUsedBytes: 23.5e9 })])).toHaveLength(2);
    expect(items([gpu({ memUsedBytes: 20e9 })])).toEqual([]);
    expect(items([gpu({ memUsedBytes: 30e9, memTotalBytes: null })])).toEqual([]);
    const failing = hostWith([]);
    if (failing.sections.system?.ok) failing.sections.system.gpuError = "nvidia-smi: exit status 9";
    expect(
      computeAttention({ now, hosts: [failing], snapshots: [], statuses: [], guestsRunningYesterday: new Set() })
        .filter((i) => i.kind === "gpu-read-failed")
        .map((i) => i.detail),
    ).toEqual(["nvidia-smi: exit status 9"]);
  });
});
