import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PhoneAlerts } from "./pages/Settings.tsx";

const status = (over: Record<string, unknown> = {}) => ({
  configured: true,
  missing: [],
  service: "phone",
  minSeverity: "warn",
  lastRunAt: null,
  lastSentAt: null,
  lastError: null,
  lastErrorAt: null,
  ...over,
});
const json = (body: unknown, code = 200) =>
  new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });

function setup(get: unknown, post?: Response) {
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) =>
    init?.method === "POST" && post ? post : json(get),
  );
  vi.stubGlobal("fetch", fetchMock);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PhoneAlerts />
    </QueryClientProvider>,
  );
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("phone alerts settings", () => {
  it("explains what is missing when off", async () => {
    setup(status({ configured: false, service: null, missing: ["HA_TOKEN"] }));
    expect(await screen.findByText(/Off: HA_TOKEN not set/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the target and sends a test notification", async () => {
    const fetchMock = setup(status(), json(status({ lastSentAt: "2026-12-17T12:00:00.000Z" })));
    expect(await screen.findByText("notify.phone")).toBeInTheDocument();
    expect(screen.getByText("warnings and critical items")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Send test notification" }));
    expect(await screen.findByText("Sent. Check your phone.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/alerts/test", expect.objectContaining({ method: "POST" }));
  });

  it("shows Home Assistant's refusal", async () => {
    setup(
      status({ lastError: "HTTP 401" }),
      json({ statusCode: 502, error: "Bad Gateway", message: "Home Assistant refused the test notification" }, 502),
    );
    expect(await screen.findByText("HTTP 401")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Send test notification" }));
    expect(await screen.findByText(/Home Assistant refused the test notification/)).toBeInTheDocument();
  });
});
