import { render, screen } from "@testing-library/react";
import { QueueKpi } from "./pages/Dev.tsx";
import { KpiRow } from "./kpi.tsx";

const now = Date.parse("2026-12-18T12:00:00Z");
type Runs = NonNullable<Parameters<typeof QueueKpi>[0]["runs"]>;
const run = (id: string, status: "queued" | "running", queuedAt?: string | null): Runs[number] => ({
  repo: "o/r",
  id,
  status,
  branch: "main",
  ...(queuedAt === undefined ? {} : { queuedAt }),
  startedAt: null,
  durationSec: null,
  htmlUrl: null,
});
const kpi = (runs: Runs | undefined, status: Parameters<typeof QueueKpi>[0]["status"] = "ok") => {
  render(
    <KpiRow label="Dev summary">
      <QueueKpi runs={runs} status={status} now={now} />
    </KpiRow>,
  );
  return screen.getByText("Queued CI").closest("li");
};

describe("queued CI KPI", () => {
  it("counts runs waiting for a runner and shows the oldest in minutes", () => {
    const li = kpi([
      run("1", "queued", "2026-12-18T11:18:00Z"),
      run("2", "queued", "2026-12-18T11:50:00Z"),
      run("3", "running"),
      run("4", "queued"), // waiting on an approval: not counted
    ]);
    expect(li).toHaveTextContent("2");
    expect(li).toHaveTextContent("oldest 42 min");
  });
  it("switches to hours and minutes from 60 min", () => {
    expect(kpi([run("1", "queued", "2026-12-18T10:35:00Z")])).toHaveTextContent("oldest 1h 25m");
  });
  it("says none queued when nothing waits for a runner", () => {
    expect(kpi([run("3", "running")])).toHaveTextContent("none queued");
  });
  it("says age unknown when no queued run has a time", () => {
    expect(kpi([run("1", "queued", null)])).toHaveTextContent("age unknown");
  });
  it("shows a dash when forges are not configured", () => {
    expect(kpi(undefined, "not-configured")).toHaveTextContent("—forges not configured");
  });
  it("shows only a dash while the forges status is loading", () => {
    // Before the status arrives, and before the snapshot arrives: a dash, no caption.
    const statuses: Parameters<typeof QueueKpi>[0]["status"][] = [undefined, "ok"];
    for (const status of statuses) {
      const { unmount } = render(
        <KpiRow label="Dev summary">
          <QueueKpi runs={undefined} status={status} now={now} />
        </KpiRow>,
      );
      const li = screen.getByText("Queued CI").closest("li");
      expect(li).toHaveTextContent("—");
      expect(li).not.toHaveTextContent("forges");
      unmount();
    }
  });
  it("does not trust a stale snapshot", () => {
    expect(kpi([run("1", "queued", "2026-12-18T11:00:00Z")], "error")).toHaveTextContent("—forges not responding");
  });
});
