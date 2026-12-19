import { identity, hash } from "./identity.tsx";
import { jobKind, layoutRibbons, ribbons } from "./queueModel.ts";
import { bucketByHost } from "./series.ts";
import { bucketCounts, projectName, triad } from "./threadStats.ts";
import { groupColors } from "./pages/Usage.tsx";
import { lowSpace } from "./pages/Storage.tsx";

describe("host identity", () => {
  it("is stable and spreads names over slots and glyphs", () => {
    expect(identity("vega")).toEqual(identity("VEGA"));
    const names = ["mbp", "pve-local", "vega", "helm", "europa", "siva", "nas", "pi-1", "pi-2", "pi-3"];
    expect(new Set(names.map((n) => identity(n).slot)).size).toBeGreaterThanOrEqual(5);
    expect(new Set(names.map((n) => identity(n).glyph)).size).toBeGreaterThanOrEqual(5);
    expect(hash("a")).not.toBe(hash("b"));
  });
});

describe("queue flow", () => {
  const jobs = [
    { project: "a", hostName: "h1", state: "running", exitCode: null },
    { project: "a", hostName: "h1", state: "running", exitCode: null },
    { project: "a", hostName: "h2", state: "queued", exitCode: null },
    { project: null, hostName: "h2", state: "done", exitCode: 0 },
    { project: "b", hostName: "h2", state: "failed", exitCode: 1 },
  ];
  it("classifies jobs", () => {
    expect(jobKind("running", null)).toBe("running");
    expect(jobKind("queued", null)).toBe("waiting");
    expect(jobKind("done", 2)).toBe("failed");
    expect(jobKind("done", 0)).toBe("done");
  });
  it("only live work flows, grouped per project, host and state", () => {
    const rs = ribbons(jobs);
    expect(rs).toEqual([
      { project: "a", host: "h1", kind: "running", count: 2 },
      { project: "a", host: "h2", kind: "waiting", count: 1 },
    ]);
  });
  it("lays out cubic paths and fans out ribbons that share a node", () => {
    const rs = ribbons(jobs);
    const l = layoutRibbons(rs, ["a"], ["h1", "h2"], 50);
    expect(l).toHaveLength(2);
    expect(l[0]?.path).toMatch(/^M0 [\d.]+ C50 [\d.]+ 50 [\d.]+ 100 [\d.]+$/);
    expect(l[0]?.path.split(" ")[1]).not.toBe(l[1]?.path.split(" ")[1]);
    expect((l[0]?.width ?? 0) > (l[1]?.width ?? 0)).toBe(true);
  });
});

describe("thread and usage stats", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");
  const th = [
    { updatedAt: "2026-12-14T11:00:00Z", source: "claude" },
    { updatedAt: "2026-12-14T10:30:00Z", source: "claude" },
    { updatedAt: "2026-12-13T12:30:00Z", source: "codex" },
    { updatedAt: "2026-10-01T00:00:00Z", source: "codex" },
  ];
  it("buckets by day, ignoring items outside the range", () => {
    const m = bucketCounts(th, (t) => t.source, now, 86_400_000, 7);
    expect(m.get("claude")?.at(-1)).toBe(2);
    expect(m.get("codex")?.at(-1)).toBe(1);
    expect(m.get("codex")?.reduce((a, b) => a + b, 0)).toBe(1);
  });
  it("ranks triad rows with shares", () => {
    const rows = triad(bucketCounts(th, (t) => t.source, now, 86_400_000, 7));
    expect(rows[0]).toMatchObject({ name: "claude", total: 2 });
    expect(rows[0]?.share).toBeCloseTo(2 / 3);
    expect(projectName("/a/b/overwatch")).toBe("overwatch");
    expect(projectName(null)).toBe("no project");
  });
  it("keeps gaps visible in per-host buckets", () => {
    const b = bucketByHost(
      [
        {
          name: "h",
          points: [
            { t: now - 60_000, v: 10 },
            { t: now - 30_000, v: 20 },
          ],
        },
      ],
      now,
      300_000,
      2,
    );
    expect(b.at(-1)?.values[0]?.v).toBe(15);
    expect(b[0]?.values[0]?.v).toBeNull();
  });
  it("colours usage groups by entity, folding past eight", () => {
    const groups = Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, label: `m${i}` }));
    const c = groupColors("model", groups);
    expect(c.get("k0")).toBe("var(--s1)");
    expect(c.get("k9")).toBe("var(--muted)");
    expect(groupColors("host", [{ key: "x", label: "vega" }]).get("x")).toBe(identity("vega").color);
  });
  it("flags low disk space at 85 percent", () => {
    expect(lowSpace({ total: 100, used: 85 })).toBe(true);
    expect(lowSpace({ total: 100, used: 84 })).toBe(false);
    expect(lowSpace({ total: 0, used: 0 })).toBe(false);
  });
});
