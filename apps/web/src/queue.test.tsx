import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { QueuePage } from "./pages/Queue.tsx";
import { jobKind, moveTo, ribbons } from "./queueModel.ts";

const job = (id: number, title: string) => ({
  id,
  title,
  project: "overwatch",
  branch: "main",
  state: "done",
  phase: null,
  lane: null,
  submittedAt: "2026-12-14T08:00:00Z",
  startedAt: "2026-12-14T08:00:00Z",
  finishedAt: "2026-12-14T08:05:00Z",
  exitCode: 0,
  peakMemoryBytes: null,
  cpuSeconds: null,
  hostId: "h1",
  hostName: "mbp",
});

afterEach(() => vi.unstubAllGlobals());

describe("queue page", () => {
  it("highlights and scrolls to the job a Recent work tile links to, once", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify({ jobs: [job(4, "lint"), job(5, "tests")], lanes: [] }))),
      ),
    );
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { rerender } = render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/queue?job=h1%3A5"]}>
          <QueuePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const row = (await screen.findByText("tests")).closest("li");
    expect(row).toHaveAttribute("aria-current", "true");
    expect(screen.getByText("lint").closest("li")).not.toHaveAttribute("aria-current");
    expect(scroll).toHaveBeenCalledTimes(1);
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/queue?job=h1%3A5"]}>
          <QueuePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  const lease = (id: number, state: string, pos?: number, host = "h1") => ({
    ...job(id, `#${id} stories`),
    hostId: host,
    hostName: host === "h1" ? "mbp" : "nas",
    kind: "lease",
    lane: "coderabbit",
    state,
    startedAt: state === "held" ? "2026-12-14T08:00:00Z" : null,
    finishedAt: null,
    exitCode: null,
    canReorder: state === "queued",
    ...(pos ? { queuePosition: pos } : {}),
  });
  const lane = (host: string, over: object = {}) => ({
    name: "coderabbit",
    label: "CodeRabbit",
    concurrency: 1,
    running: 0,
    held: 1,
    waiting: 3,
    hostId: host,
    hostName: host === "h1" ? "mbp" : "nas",
    canMove: true,
    ...over,
  });
  const renderQueue = (body: object) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(JSON.stringify(body)))),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <QueuePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };
  const three = [lease(1, "held"), lease(2, "queued", 1), lease(3, "queued", 2), lease(4, "queued", 3)];

  it("shows a held lease in its lane, with no move controls, and reorders into a queue.reorder plan link", async () => {
    renderQueue({
      jobs: three,
      lanes: [lane("h1"), { ...lane("h1", { name: "qa", label: "QA", held: 0, waiting: 0 }) }],
    });
    const list = await screen.findByRole("list", { name: "CodeRabbit entries" });
    expect(list.textContent).toContain("Held since");
    expect(screen.getByText("Nothing in QA.")).toBeInTheDocument();
    const user = userEvent.setup();
    const reorder = screen.getAllByRole("button", { name: "Reorder" })[0]!;
    await user.click(reorder);
    // Entering the mode moves focus onto the first usable move control.
    expect(screen.getByRole("button", { name: "Move #2 stories down" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: /Move #1 stories/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Move #2 stories up" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Move #2 stories down" }));
    expect(screen.getAllByRole("status")[0]).toHaveTextContent("#2 stories moved to position 2 of 3");
    expect(screen.getByRole("button", { name: "Move #2 stories down" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Move #4 stories to top" }));
    // #4 is first now: Top and Up are disabled, so focus falls to its Down control.
    expect(screen.getByRole("button", { name: "Move #4 stories down" })).toHaveFocus();
    const apply = screen.getByRole("link", { name: "Apply order" });
    expect(new URL(apply.getAttribute("href") ?? "", "http://x").searchParams.get("order")).toBe("4,3,2");
    expect(apply.getAttribute("href")).toContain("action=queue.reorder");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("link", { name: "Apply order" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Reorder" })[0]).toHaveFocus();
  });

  it("offers Reorder per host and names the host when several report lanes", async () => {
    renderQueue({
      jobs: [...three, lease(11, "held", undefined, "h2"), lease(12, "queued", 1, "h2"), lease(13, "queued", 2, "h2")],
      lanes: [lane("h1"), lane("h2", { waiting: 2 })],
    });
    expect(await screen.findByRole("list", { name: "CodeRabbit on mbp entries" })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "CodeRabbit on nas entries" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Reorder" })).toHaveLength(2);
  });

  it("disables Reorder and says why when the installed agent-heavy cannot move", async () => {
    renderQueue({ jobs: three, lanes: [lane("h1", { canMove: false })] });
    expect(await screen.findByText("The installed agent-heavy is too old to reorder.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reorder" })).toBeDisabled();
  });

  it("shows a job once: in its lane while it is there, below when it has ended", async () => {
    const cmd = { ...job(20, "unit tests"), state: "running", exitCode: null, finishedAt: null, lane: "default" };
    renderQueue({
      jobs: [cmd, lease(1, "held"), lease(2, "queued", 1), { ...lease(3, "dropped"), phase: "Dropped (owner exited)" }],
      lanes: [lane("h1"), lane("h1", { name: "default", label: "Default", concurrency: 2, held: 0, waiting: 0 })],
    });
    const ended = (await screen.findByRole("heading", { name: "Finished" })).closest("section")!;
    expect(screen.getAllByText("unit tests")).toHaveLength(1);
    expect(within(ended).queryByText("unit tests")).toBeNull();
    // An ended lease says why, so a lost place in the lane is visible.
    expect(within(ended).getByText("Dropped (owner exited)")).toBeInTheDocument();
    // The held lease and the waiting lease are left to the lane headers.
    expect(screen.getByText("1 running, 0 waiting", { selector: "p" })).toBeInTheDocument();
  });

  it("marks the linked job in its lane too", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(JSON.stringify({ jobs: three, lanes: [lane("h1")] })))),
    );
    Element.prototype.scrollIntoView = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/queue?job=h1%3A3"]}>
          <QueuePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect((await screen.findByText("#3 stories")).closest("li")).toHaveAttribute("aria-current", "true");
  });

  it("calls a cancelled job Cancelled and leaves it out of the failures", async () => {
    renderQueue({ jobs: [{ ...job(22, "stopped build"), state: "done", exitCode: 130 }], lanes: [lane("h1")] });
    expect((await screen.findAllByText(/^Cancelled/)).length).toBeGreaterThan(0);
    expect(screen.getByText("0 running, 0 waiting", { selector: "p" })).toBeInTheDocument();
  });

  it("labels lane-row leases, and does not call a paused job running", async () => {
    const paused = { ...job(21, "paused build"), state: "paused", exitCode: null, finishedAt: null, lane: "default" };
    renderQueue({
      jobs: [paused, { ...lease(1, "held"), project: "" }, lease(2, "queued", 1), lease(3, "held", undefined, "h2")],
      lanes: [lane("h1"), lane("h2", { waiting: 0 })],
    });
    expect(await screen.findByRole("list", { name: "CodeRabbit on mbp entries" })).toHaveTextContent(
      "CodeRabbit lease",
    );
    expect(screen.getByText("0 running, 0 waiting", { selector: "p" })).toBeInTheDocument();
    // No lane of its machine is this one's: it is not lost.
    const other = screen.getByRole("heading", { name: "Other jobs" }).closest("section")!;
    expect(within(other).getByText("Paused")).toBeInTheDocument();
  });

  it("falls back to the raw lane name, then to Queue, when a lease's lane is unknown", async () => {
    renderQueue({
      jobs: [
        { ...lease(1, "held"), project: "", lane: "zzz" },
        { ...lease(2, "held"), project: "", lane: null },
      ],
      lanes: [],
    });
    const jobsList = (await screen.findByRole("heading", { name: "Jobs" })).closest("section")!;
    expect(jobsList.textContent).toContain("zzz lease");
    expect(jobsList.textContent).toContain("Queue lease");
  });

  it("shows the real state of a waiting entry that cannot be reordered, and omits an unknown capacity", async () => {
    const { concurrency: _c, ...noLimit } = lane("h1");
    renderQueue({
      jobs: [
        lease(1, "held"),
        { ...lease(2, "stashed", 1), canReorder: false, project: "" },
        { ...lease(3, "queued", 2), project: "" },
      ],
      lanes: [noLimit],
    });
    const list = await screen.findByRole("list", { name: "CodeRabbit entries" });
    expect(list.textContent).toContain("#1, stashed");
    expect(list.textContent).toContain("#2, queued");
    expect(screen.getByText(/^1 in use, 3 waiting$/)).toBeInTheDocument();
  });

  it("asks for a newer overwatchd when the daemon does not report canMove", async () => {
    const { canMove: _unused, ...old } = lane("h1");
    renderQueue({ jobs: three, lanes: [old] });
    expect(await screen.findByText("Update overwatchd on this machine to reorder.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reorder" })).toBeDisabled();
  });
});

describe("jobKind", () => {
  it("uses agent-heavy's buckets", () => {
    for (const s of ["running", "paused", "held"]) expect(jobKind(s, null)).toBe("running");
    for (const s of ["queued", "stashed"]) expect(jobKind(s, null)).toBe("waiting");
    for (const s of ["done", "released", "expired", "dropped"]) expect(jobKind(s, null)).toBe("done");
    expect(jobKind("done", 1)).toBe("failed");
    // Cancelled is finished, not failed; killed from outside (143) or called failed by the queue still is.
    expect(jobKind("done", 130)).toBe("done");
    expect(jobKind("cancelled", null)).toBe("done");
    expect(jobKind("done", 143)).toBe("failed");
    expect(jobKind("failed", 130)).toBe("failed");
  });
});

describe("ribbons", () => {
  it("leaves leases out of the project-to-host flow", () => {
    const base = { hostName: "mbp", exitCode: null };
    const rs = ribbons([
      { ...base, project: "", kind: "lease", state: "held" },
      { ...base, project: "", kind: "lease", state: "queued" },
      { ...base, project: "wenv", kind: "command", state: "running" },
    ]);
    expect(rs).toEqual([{ project: "wenv", host: "mbp", kind: "running", count: 1 }]);
  });
});

describe("moveTo", () => {
  it("moves an id to a clamped position", () => {
    expect(moveTo([1, 2, 3, 4], 4, 0)).toEqual([4, 1, 2, 3]);
    expect(moveTo([1, 2, 3, 4], 1, 2)).toEqual([2, 3, 1, 4]);
    expect(moveTo([1, 2, 3], 1, 99)).toEqual([2, 3, 1]);
    expect(moveTo([1, 2, 3], 7, 0)).toEqual([1, 2, 3]);
  });
});
