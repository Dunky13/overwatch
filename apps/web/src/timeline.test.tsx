import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as mount, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { AgentTimeline, lanesIn, ticksFor } from "./pages/AgentTimeline.tsx";

const render = (ui: ReactElement) =>
  mount(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
const now = Date.parse("2026-12-18T12:00:00Z");
const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
const span = (startH: number, endH: number, status: "completed" | "running" | "failed" | "stopped" = "completed") => ({
  start: ago(startH),
  end: ago(endH),
  turns: 3,
  status,
});
type Lane = {
  id: string;
  title: string;
  project: string;
  provider: string;
  fork: boolean;
  spans: ReturnType<typeof span>[];
  subagents?: { count: number; spans: ReturnType<typeof span>[] };
};
const lane = (id: string, spans: ReturnType<typeof span>[], more: Partial<Lane> = {}): Lane => ({
  id,
  title: `Thread ${id}`,
  project: "/code/overwatch",
  provider: "claudeAgent",
  fork: false,
  spans,
  ...more,
});
const timeline = (threads: Lane[], skippedTurns?: number) => [
  { hostId: "h", hostName: "mbp", since: ago(168), error: null, threads, skippedTurns },
];

describe("agent timeline", () => {
  it("keeps lanes active in the window, most recently active first", () => {
    const tl = timeline([
      lane("old", [span(50, 49)]),
      lane("a", [span(5, 4)]),
      lane("b", [span(3, 0, "running")]),
      // Only its subagents worked recently: still in, ordered by their activity.
      lane("c", [span(40, 39)], { subagents: { count: 2, spans: [span(4, 3.5)] } }),
    ]);
    expect(lanesIn(tl, now - 86_400_000).map((l) => l.id)).toEqual(["b", "c", "a"]);
    expect(lanesIn(tl, now - 7 * 86_400_000).map((l) => l.id)).toEqual(["b", "c", "a", "old"]);
  });

  it("describes each lane, switches range, and shows more on request", () => {
    const many = Array.from({ length: 17 }, (_, i) => lane(`t${i}`, [span(i + 1, i + 0.5)]));
    const live = lane("live", [span(2, 0, "running")], {
      fork: true,
      subagents: { count: 4, spans: [span(3, 2.5, "failed"), span(1.5, 1, "stopped"), span(0.5, -1, "running")] },
    });
    render(<AgentTimeline timelines={timeline([live, ...many], 2)} now={now} />);
    expect(
      screen.getByRole("img", { name: /^Thread live: 1 stretch of work, 3 turns, running now/ }),
    ).toBeInTheDocument();
    // Outcomes are named, not only coloured.
    expect(
      screen.getByRole("img", {
        name: "4 subagents of Thread live: 3 stretches of work, 9 turns (1 failed, 1 stopped), running now",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText(/· fork/)).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("mbp: 2 turn records could not be read and are left out.");
    expect(screen.getAllByRole("listitem")).toHaveLength(15);
    fireEvent.click(screen.getByRole("button", { name: "Show 3 more" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(18);
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    expect(screen.getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  });

  it("clamps a bar reaching past now to the track", () => {
    const { container } = render(
      <AgentTimeline timelines={timeline([lane("x", [span(1, -2, "running")])])} now={now} />,
    );
    const bar = container.querySelector<HTMLElement>(".tl-running");
    expect(Number.parseFloat(bar?.style.left ?? "") + Number.parseFloat(bar?.style.width ?? "")).toBeCloseTo(100);
  });

  it("puts ticks on local wall-clock boundaries", () => {
    const from = now - 86_400_000;
    const hours = ticksFor("24h", from, now);
    expect(hours.length).toBeGreaterThanOrEqual(7);
    expect(hours.every((t) => new Date(t).getMinutes() === 0 && new Date(t).getHours() % 3 === 0)).toBe(true);
    const days = ticksFor("7d", now - 7 * 86_400_000, now);
    expect(days.every((t) => new Date(t).getHours() === 0 && new Date(t).getMinutes() === 0)).toBe(true);
    expect(days.length).toBeGreaterThanOrEqual(6);
  });

  it("says when nothing ran, and shows a host's read error", () => {
    render(
      <AgentTimeline
        timelines={[{ hostId: "h", hostName: "mbp", since: ago(168), error: "no such table", threads: [] }]}
        now={now}
      />,
    );
    expect(screen.getByText("No T3 Code activity in this range")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("mbp: the timeline could not be read (no such table).");
  });
});
