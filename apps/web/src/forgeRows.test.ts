import { queuedCi } from "./forgeRows.tsx";

const now = Date.parse("2026-12-18T12:00:00Z");
type Runs = Parameters<typeof queuedCi>[0];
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

describe("queued CI", () => {
  it("counts runs waiting for a runner and names the oldest", () => {
    const runs = [
      run("1", "queued", "2026-12-18T11:18:00Z"),
      run("2", "queued", "2026-12-18T11:50:00Z"),
      run("3", "running"),
      run("4", "queued"), // waiting on an approval: not counted
    ];
    expect(queuedCi(runs, now)).toBe("2 queued, oldest 42 min");
  });
  it("leaves out an age nobody knows, and says nothing when nothing waits for a runner", () => {
    expect(queuedCi([run("1", "queued", null)], now)).toBe("1 queued");
    expect(queuedCi([run("3", "running")], now)).toBeNull();
  });
});
