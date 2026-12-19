import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { z } from "zod";
import type { HostSummary } from "@overwatch/protocol";
import { DaemonVersion } from "./pages/Hosts.tsx";
import { ToastProvider } from "./toast.tsx";

const host = (over: Partial<z.infer<typeof HostSummary>> = {}): z.infer<typeof HostSummary> => ({
  id: "h1",
  name: "vega",
  roles: [],
  executor: false,
  createdAt: "2026-12-14T00:00:00.000Z",
  lastSeenAt: null,
  online: true,
  info: null,
  cpuPercent: null,
  memUsedBytes: null,
  memTotalBytes: null,
  diskMaxPercent: null,
  gpuPercent: null,
  gpuMemPercent: null,
  peaks: { cpu: null, mem: null, gpu: null },
  piThrottled: null,
  daemonVersion: "0.1.0",
  latestDaemonVersion: "0.2.0",
  outdated: true,
  updateRequested: false,
  ...over,
});
const wrap = (h: z.infer<typeof HostSummary>) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <DaemonVersion h={h} />
      </ToastProvider>
    </QueryClientProvider>,
  );

afterEach(() => vi.restoreAllMocks());

describe("daemon version and update", () => {
  it("shows version, outdated badge and only updates after the confirm dialog", async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify(host({ updateRequested: true })), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    const user = userEvent.setup();
    wrap(host());
    expect(screen.getByText("v0.1.0")).toBeInTheDocument();
    expect(screen.getByText(/Outdated, latest v0.2.0/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Update overwatchd on vega" }));
    expect(fetchMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Update overwatchd on vega" }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith("/api/hosts/h1/update", expect.objectContaining({ method: "POST" }));
    expect(await screen.findByText(/Update requested for vega/)).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
  it("hides the button once an update is requested and for current daemons", () => {
    wrap(host({ updateRequested: true }));
    expect(screen.getByText("Update requested")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("shows nothing alarming for an up-to-date daemon", () => {
    wrap(host({ outdated: false, latestDaemonVersion: "0.1.0" }));
    expect(screen.queryByText(/Outdated/)).toBeNull();
  });
});
