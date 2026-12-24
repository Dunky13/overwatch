import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { z } from "zod";
import type { HostInfo, HostSummary } from "@overwatch/protocol";
import { MemoryRouter } from "react-router";
import { DaemonVersion, OldDaemon, OldDaemons } from "./pages/Hosts.tsx";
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
  diskMaxMount: null,
  gpuPercent: null,
  gpuMemPercent: null,
  peaks: { cpu: null, mem: null, gpu: null },
  piThrottled: null,
  asleep: false,
  daemonVersion: "0.1.0",
  latestDaemonVersion: "0.2.0",
  outdated: true,
  updateRequested: false,
  ...over,
});
const hostInfo: z.infer<typeof HostInfo> = {
  hostname: "vega",
  os: "linux",
  osVersion: "13",
  kernel: "6",
  arch: "aarch64",
  model: null,
  cpuCount: 4,
  memTotalBytes: 1,
  bootTime: "2026-12-01T00:00:00Z",
  daemonVersion: "0.1.0",
  roles: [],
};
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
    await user.click(screen.getByRole("button", { name: "Update now: overwatchd on vega" }));
    expect(fetchMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Update now: overwatchd on vega" }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith("/api/hosts/h1/update", expect.objectContaining({ method: "POST" }));
    expect(await screen.findByText(/Update requested for vega/)).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
  it("updates every machine that is on with one button, and says what happens to the others", async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify(host({ updateRequested: true })), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("confirm", () => true);
    const list = [
      host({ id: "a", name: "vega" }),
      host({ id: "b", name: "lyra" }),
      host({ id: "c", name: "mira", online: false }),
      host({ id: "d", name: "mac", outdated: false }),
    ];
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <OldDaemons hosts={list} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("note")).toHaveTextContent(/3 machines run an old Overwatch daemon/);
    expect(screen.getByRole("note")).toHaveTextContent(/mira will update when back on/);
    await userEvent.click(screen.getByRole("button", { name: "Update all now: overwatchd on 2 machines" }));
    expect(await screen.findByText("Update requested for 2 machines.")).toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/hosts/a/update", "/api/hosts/b/update"]);
    vi.unstubAllGlobals();
  });
  it("names the machines that could not be asked", async () => {
    vi.stubGlobal("fetch", (url: string) =>
      Promise.resolve(
        url.includes("/b/")
          ? new Response(JSON.stringify({ statusCode: 500, error: "x", message: "x" }), { status: 500 })
          : new Response(JSON.stringify(host()), { status: 200 }),
      ),
    );
    vi.stubGlobal("confirm", () => true);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <OldDaemons hosts={[host({ id: "a", name: "vega" }), host({ id: "b", name: "lyra" })]} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: /^Update all now/ }));
    expect(await screen.findByText("Could not ask lyra to update. Try again.")).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
  it("offers no button where updates are switched off, and says what to do", () => {
    const h = host();
    const info = { ...hostInfo, autoUpdate: false };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <OldDaemons hosts={[{ ...h, info }]} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("note")).toHaveTextContent("Updates are off on vega: run overwatchd update there.");
    expect(screen.getByRole("note")).not.toHaveTextContent(/by itself/);
  });
  it("says so when the version a notice asks for is not out yet", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(JSON.stringify({ hosts: [host({ outdated: false, latestDaemonVersion: "0.1.0" })] }), {
          status: 200,
        }),
      ),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ToastProvider>
            <OldDaemon id="h1" />
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/That version is not released yet/)).toBeInTheDocument();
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
