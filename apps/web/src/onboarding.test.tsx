import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PairingCard, formatCode } from "./onboarding.tsx";
import { ToastProvider } from "./toast.tsx";

const pairing = {
  id: "8d5f0a52-2f4a-4a37-8c1b-0f2f6a1b2c3d",
  code: "482193",
  hostname: "mbp",
  os: "macos",
  osVersion: "27.2",
  arch: "aarch64",
  model: "Mac16,1",
  sourceIp: "10.100.40.30",
  suggestedRoles: ["workstation" as const],
  createdAt: "2026-12-14T10:00:00.000Z",
  expiresAt: "2026-12-14T11:00:00.000Z",
  ageSec: 90,
};

const wrap = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <ul>
          <PairingCard p={pairing} />
        </ul>
      </ToastProvider>
    </QueryClientProvider>,
  );

afterEach(() => vi.unstubAllGlobals());

describe("pairing card", () => {
  it("formats the code large and asks to compare it", () => {
    expect(formatCode("482193")).toBe("482 193");
    wrap();
    expect(screen.getByText("482 193")).toBeInTheDocument();
    expect(screen.getByText("Check this matches the code on the machine.")).toBeInTheDocument();
    expect(screen.getByText(/10\.100\.40\.30/)).toBeInTheDocument();
  });
  it("approves with the adjusted roles", async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify({ hostId: "h", name: "mbp" }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    wrap();
    await user.click(screen.getByRole("button", { name: "pi" }));
    await user.click(screen.getByRole("button", { name: "Approve" }));
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`/api/pairings/${pairing.id}/approve`);
    expect(JSON.parse(String(init?.body))).toEqual({ roles: ["workstation", "pi"] });
    expect(await screen.findByText(/mbp approved/)).toBeInTheDocument();
  });
  it("rejects", async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    wrap();
    await user.click(screen.getByRole("button", { name: "Reject" }));
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/pairings/${pairing.id}/reject`);
  });
});
