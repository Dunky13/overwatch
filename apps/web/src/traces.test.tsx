import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { toolLabel, TracesPage } from "./pages/Traces.tsx";

const trace = (n: number, tools: string[], source = "claude") => ({
  hostId: "h",
  hostName: "mbp",
  id: n.toString(16).padStart(16, "0"),
  at: "2026-12-18T11:59:00.000Z",
  source,
  session: "0b5c6f9e-1111-2222-3333-4444deadbeef",
  project: "/code/overwatch",
  model: "claude-opus-5-5",
  inputTokens: 2,
  outputTokens: 400,
  cacheReadTokens: 120000,
  cacheWriteTokens: 0,
  tools,
});
const body = (traces: ReturnType<typeof trace>[], nextBefore: string | null = null) => ({
  traces,
  nextBefore,
  models: ["claude-opus-5-5"],
  tools: ["Bash", "Read"],
  projects: ["/code/overwatch"],
  pipeline: [
    {
      hostId: "h",
      hostName: "mbp",
      lastReportAt: "2026-12-18T11:58:00.000Z",
      capturing: true,
      lastBatch: 12,
      lastDropped: 0,
      droppedTotal: 1412,
      count24h: 6412,
      tokens24h: 4_500_000,
      stored: 6412,
      lastTraceAt: "2026-12-18T11:59:00.000Z",
    },
  ],
  retentionDays: 30,
});

afterEach(() => vi.unstubAllGlobals());

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <TracesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("traces page", () => {
  it("shows capture per host and requests, and filters by a tool when its chip is clicked", async () => {
    const fetchMock = vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.includes("tool=Read") ? body([trace(2, ["Read"])]) : body([trace(1, ["Bash"]), trace(2, ["Read"])]),
          ),
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    const pipeline = await screen.findByRole("table", { name: "Trace capture per machine" });
    expect(within(pipeline).getByText("capturing")).toBeInTheDocument();
    expect(within(pipeline).getByText("6,412")).toBeInTheDocument();
    expect(within(pipeline).getByText("1,412")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Read" }));
    expect(screen.getByLabelText("Tool")).toHaveValue("Read");
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("tool=Read"), expect.anything()),
    );
  });

  it("loads older requests into the same table, filters by session, and searches on submit", async () => {
    const older = {
      ...body([trace(3, [], "codex")]),
      pipeline: undefined,
      models: undefined,
      projects: undefined,
      tools: undefined,
    };
    const fetchMock = vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(url.includes("before=") ? older : body([trace(1, ["Bash"])], "1~h~0000000000000001")),
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Load older requests" }));
    const table = screen.getByRole("table", { name: "Requests" });
    await vi.waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(3)); // header + 2
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("before=1%7Eh%7E0000000000000001"),
      expect.anything(),
    );
    // Codex logs carry no tool calls: say so rather than "none".
    expect(within(table).getByText("not recorded")).toBeInTheDocument();
    expect(screen.getAllByRole("table", { name: "Requests" })).toHaveLength(1);

    fireEvent.click(within(table).getAllByRole("button", { name: "session …deadbeef" })[0]!);
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("session=0b5c6f9e"), expect.anything()),
    );
    expect(screen.getByRole("button", { name: "Clear session" })).toBeInTheDocument();

    const calls = fetchMock.mock.calls.length;
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "overwatch" } });
    expect(fetchMock.mock.calls.length).toBe(calls);
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("q=overwatch"), expect.anything()),
    );
  });

  it("shortens MCP tool names", () => {
    expect(toolLabel("mcp__t3-code__t3_background_wait")).toBe("t3-code · t3_background_wait");
    expect(toolLabel("Bash")).toBe("Bash");
  });
});
