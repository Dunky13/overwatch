import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { z } from "zod";
import { ApiFailure, api } from "./api.ts";
import { useOverview } from "./queries.ts";
import { Async } from "./ui.tsx";

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

afterEach(() => vi.unstubAllGlobals());

describe("api", () => {
  it("returns parsed data", async () => {
    vi.stubGlobal("fetch", () => json({ a: 1 }));
    expect(await api("/api/x", z.object({ a: z.number() }))).toEqual({ a: 1 });
  });
  it("turns a contract mismatch into a status-0 failure listing the issue", async () => {
    vi.stubGlobal("fetch", () => json({ a: "nope" }));
    const err = await api("/api/x", z.object({ a: z.number() })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiFailure);
    if (err instanceof ApiFailure) {
      expect(err.status).toBe(0);
      expect(err.issues[0]?.path).toBe("a");
    }
  });
  it("surfaces hub error bodies and 401", async () => {
    vi.stubGlobal("fetch", () => json({ statusCode: 401, error: "Unauthorized", message: "Sign in required" }, 401));
    const err = await api("/api/x", z.object({})).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 401, message: "Sign in required" });
  });
  it("renders an error state, not a blank page, when a response fails to parse", async () => {
    vi.stubGlobal("fetch", () => json({ generatedAt: "not a date" }));
    function Probe() {
      return <Async q={useOverview()}>{() => <p>loaded</p>}</Async>;
    }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Probe />
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("hub and web disagree on the contract");
    expect(screen.queryByText("loaded")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});
