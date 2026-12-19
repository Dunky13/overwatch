import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { finishAt, Printer3dPanel } from "./pages/Printer3dPanel.tsx";

const snapshot = (state: string, extra: Record<string, unknown> = {}) => ({
  state,
  job: {
    id: 7,
    name: "friend-3-parts.bgcode",
    state: "printing",
    progress: 26,
    timePrintingSec: 1800,
    timeRemainingSec: 4440,
    thumbnail: "/thumb/l/usb/FRIEND~1.BGC",
  },
  temps: { nozzle: 214.6, nozzleTarget: 215, bed: 59.9, bedTarget: 60 },
  pausedSince: null,
  history: [{ id: 6, name: "v2.bgcode", result: "error", endedAt: "2026-12-18T12:00:00.000Z", durationSec: 300 }],
  lastSeen: "2026-12-18T15:00:00.000Z",
  ...extra,
});

function show(status: "ok" | "error" | "not-configured", data: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            status: {
              id: "printer3d",
              name: "3D printer",
              status,
              pollIntervalSec: 30,
              lastPollAt: null,
              lastError: status === "error" ? "connect ETIMEDOUT" : null,
              reason: status === "not-configured" ? "PRUSALINK_URL, PRUSALINK_API_KEY not set" : null,
            },
            snapshot: data ? { id: "printer3d", data } : null,
          }),
        ),
    ),
  );
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Printer3dPanel />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("3D printer panel", () => {
  it("shows the job, progress, time left, temperatures, preview and recent prints", async () => {
    show("ok", snapshot("printing"));
    expect(await screen.findByText("friend-3-parts.bgcode")).toBeInTheDocument();
    expect(screen.getByText("Printing")).toBeInTheDocument();
    expect(screen.getByRole("meter", { name: "friend-3-parts.bgcode progress" })).toHaveAttribute(
      "aria-valuenow",
      "26",
    );
    expect(screen.getByText(/1h 14m left/)).toBeInTheDocument();
    expect(screen.getByText("215 °C / 215")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Preview of friend-3-parts.bgcode" })).toHaveAttribute(
      "src",
      "/api/printer3d/thumbnail?path=%2Fthumb%2Fl%2Fusb%2FFRIEND%7E1.BGC",
    );
    expect(screen.getByRole("table", { name: "Recent 3D prints" })).toHaveTextContent("v2.bgcode");
  });

  it("keeps the last reading when the printer is off", async () => {
    show("error", snapshot("printing"));
    expect(await screen.findByText(/Off or unreachable/)).toBeInTheDocument();
    expect(screen.getByText("friend-3-parts.bgcode")).toBeInTheDocument();
    // A stale reading: no preview to fail and no finish time that keeps moving.
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByText(/left, done around/)).toBeNull();
  });

  it("computes the finish time from the reading, not from the clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T15:00:00Z"));
    const first = finishAt("2026-12-18T15:00:00.000Z", 4440);
    vi.setSystemTime(new Date("2026-12-18T15:20:00Z"));
    expect(finishAt("2026-12-18T15:00:00.000Z", 4440)).toBe(first);
    vi.useRealTimers();
  });

  it("renders nothing when no 3D printer is configured", async () => {
    const { container } = show("not-configured", null);
    await new Promise((r) => setTimeout(r, 20));
    expect(container).toBeEmptyDOMElement();
  });
});
