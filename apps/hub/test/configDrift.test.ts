import { describe, expect, it } from "vitest";
import type { DaemonReport } from "@overwatch/protocol";
import { enrolHost, hostDetail } from "../src/integrations/daemons/hosts.ts";
import { ingestReport } from "../src/integrations/daemons/ingest.ts";
import { makeApp } from "./helpers.ts";

const now = new Date("2026-12-18T12:00:00Z");
const report = (hostname: string, hash: string, modifiedAt: string): DaemonReport => ({
  protocol: 1,
  sentAt: now.toISOString(),
  host: {
    hostname,
    os: "macos",
    osVersion: "15",
    kernel: "25",
    arch: "aarch64",
    model: null,
    cpuCount: 8,
    memTotalBytes: 1,
    bootTime: "2026-12-01T00:00:00Z",
    daemonVersion: "0.1.5",
    roles: ["workstation"],
    collectors: ["agentConfig", "skills"],
  },
  agentConfig: {
    ok: true,
    truncated: false,
    files: [{ path: "~/.claude/CLAUDE.md", sha256: hash.repeat(64), size: 12, modifiedAt }],
  },
});

describe("host detail agent config view", () => {
  it("compares this host against the other workstations", async () => {
    const { db } = await makeApp();
    const a = enrolHost(db, { name: "vega", roles: ["workstation"], executor: false }, now).hostId;
    const b = enrolHost(db, { name: "mbp", roles: ["workstation"], executor: false }, now).hostId;
    ingestReport(db, a, report("vega", "a", "2026-12-18T10:00:00Z"), now);
    ingestReport(db, b, report("mbp", "b", "2026-12-01T10:00:00Z"), now);
    const row = hostDetail(db, b, now)?.agentConfigView?.rows[0];
    expect(row).toMatchObject({
      path: "~/.claude/CLAUDE.md",
      status: "differs",
      newestHost: "vega",
      newestModifiedAt: "2026-12-18T10:00:00Z",
    });
    expect(hostDetail(db, a, now)?.agentConfigView?.rows[0]?.status).toBe("same");
  });

  it("has no view for a host without the section", async () => {
    const { db } = await makeApp();
    const a = enrolHost(db, { name: "nas", roles: ["server"], executor: false }, now).hostId;
    expect(hostDetail(db, a, now)?.agentConfigView).toBeNull();
  });
});
