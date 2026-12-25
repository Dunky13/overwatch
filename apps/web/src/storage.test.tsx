import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { IgnoreVolumeRequest, type HostDetail, type HostSummary } from "@overwatch/protocol";
import { StoragePage } from "./pages/Storage.tsx";

const host: HostSummary = {
  id: "h1",
  name: "mbp",
  roles: [],
  executor: false,
  createdAt: "2026-12-14T00:00:00.000Z",
  lastSeenAt: null,
  online: true,
  info: null,
  cpuPercent: null,
  memUsedBytes: null,
  memTotalBytes: null,
  diskMaxPercent: 50,
  diskMaxMount: "/",
  gpuPercent: null,
  gpuMemPercent: null,
  peaks: { cpu: null, mem: null, gpu: null },
  piThrottled: null,
  asleep: false,
  daemonVersion: "0.1.0",
  latestDaemonVersion: "0.1.0",
  outdated: false,
  updateRequested: false,
};
const detail: HostDetail = {
  host,
  genericSections: [],
  executorCatalog: null,
  system: {
    ok: true,
    cpuPercent: 1,
    perCorePercent: [1],
    load: [0, 0, 0],
    memUsedBytes: 1,
    swapUsedBytes: 0,
    swapTotalBytes: 0,
    disks: [{ mount: "/", fs: "apfs", totalBytes: 100, usedBytes: 50 }],
    net: [],
    temperaturesC: [],
    topProcesses: [],
    piThrottled: null,
  },
  ignoredDisks: [{ mount: "/Volumes/Rex", fs: "apfs", totalBytes: 100, usedBytes: 99 }],
  projects: null,
  agentQueue: null,
  llmThreads: null,
  skills: null,
  agentConfig: null,
  agentConfigView: null,
  terminals: null,
  tailscale: null,
  containers: null,
};

afterEach(() => vi.unstubAllGlobals());

describe("storage page", () => {
  it("keeps ignored volumes out of totals and can restore or ignore one", async () => {
    const posts: unknown[] = [];
    const routes: Record<string, unknown> = {
      "/api/hosts": { hosts: [host] },
      "/api/hosts/h1": detail,
      "/api/storage/ignored": { keys: ["host:h1:/Volumes/Rex"] },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts.push(IgnoreVolumeRequest.parse(JSON.parse(String(init.body))));
        const body = init?.method === "POST" ? { keys: [] } : routes[url];
        return Promise.resolve(new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 }));
      }),
    );
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <StoragePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("link", { name: "mbp /" })).toHaveAttribute("href", "/hosts/h1");
    expect(screen.queryByText("mbp /Volumes/Rex")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Low space 0/ })).toBeInTheDocument();

    await user.click(await screen.findByRole("button", { name: /Ignored/ }));
    await user.click(screen.getByRole("button", { name: "Restore mbp /Volumes/Rex" }));
    expect(posts).toEqual([{ key: "host:h1:/Volumes/Rex", ignored: false }]);

    await user.click(screen.getByRole("button", { name: /^All/ }));
    await user.click(screen.getByRole("button", { name: "Ignore a disk" }));
    await user.click(screen.getByRole("button", { name: "Ignore mbp /" }));
    expect(posts).toContainEqual({ key: "host:h1:/", ignored: true });
  });
});
