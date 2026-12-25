import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { compareK3s, LabelSelector, type PackageDrift, type PiUpdate } from "@overwatch/protocol";
import { MemoryRouter } from "react-router";
import { PodsByNode, selects } from "./pages/Cluster.tsx";
import { PiUpdates } from "./pages/PiUpdates.tsx";
import { ToastProvider } from "./toast.tsx";

describe("upgrade plan selectors", () => {
  // The live k3s-agent / k3s-server selectors from pi-cluster, parsed like the hub does.
  const agent = LabelSelector.parse({
    matchExpressions: [{ key: "node-role.kubernetes.io/control-plane", operator: "DoesNotExist" }],
    matchLabels: { "fleet.example.net/tier": "main" },
  });
  const server = LabelSelector.parse({
    matchExpressions: [{ key: "node-role.kubernetes.io/control-plane", operator: "Exists" }],
  });
  const vega = { "node-role.kubernetes.io/control-plane": "true", "fleet.example.net/tier": "main" };
  const lyra = { "fleet.example.net/tier": "main" };
  const burst = { "fleet.example.net/tier": "3" };
  it("matches nodes like the system-upgrade-controller", () => {
    expect([selects(server, vega), selects(agent, vega)]).toEqual([true, false]);
    expect([selects(server, lyra), selects(agent, lyra)]).toEqual([false, true]);
    expect([selects(server, burst), selects(agent, burst)]).toEqual([false, false]);
    const inSel = LabelSelector.parse({ matchExpressions: [{ key: "t", operator: "In", values: ["a", "b"] }] });
    expect([selects(inSel, { t: "b" }), selects(inSel, { t: "c" }), selects(inSel, {})]).toEqual([true, false, false]);
    expect(selects(LabelSelector.parse({ matchExpressions: [{ key: "x", operator: "Gt" }] }), { x: "1" })).toBe(false);
  });
  it("orders k3s versions numerically", () => {
    expect(compareK3s("v1.37.3+k3s1", "v1.36.2+k3s1")).toBeGreaterThan(0);
    expect(compareK3s("v1.36.10+k3s1", "v1.36.9+k3s2")).toBeGreaterThan(0);
    expect(compareK3s("v1.36.2+k3s2", "v1.36.2+k3s1")).toBeGreaterThan(0);
    expect(compareK3s("v1.36.2+k3s1", "v1.36.2+k3s1")).toBe(0);
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("pods by node", () => {
  it("groups pods per node, marks the control plane and opens a container's logs", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        urls.push(url);
        return Promise.resolve(new Response(JSON.stringify({ text: "line one\nline two\n", truncated: false })));
      }),
    );
    const node = (name: string, controlPlane: boolean) => ({
      name,
      ready: true,
      kubeletVersion: "v1.36.2+k3s1",
      cpuAllocatable: 4,
      memAllocatableBytes: 1,
      cpuUsage: null,
      memUsageBytes: null,
      podCount: 1,
      labels: {},
      controlPlane,
      cordoned: false,
      osImage: "Debian GNU/Linux 13 (trixie)",
      kernelVersion: "6.18",
    });
    const pod = (name: string, nodeName: string, containers: string[], ready: number) => ({
      namespace: "flux-system",
      name,
      node: nodeName,
      phase: "Running",
      ready,
      containers,
      restarts: 0,
      startedAt: null,
    });
    const k = {
      nodes: [node("vega", true), node("lyra", false)],
      pods: [pod("source-controller", "vega", ["manager", "sidecar"], 2), pod("web", "lyra", ["web"], 0)],
      upgradePlans: [],
      latestK3s: null,
      notReadyPods: [],
      warningEvents: [],
      totalRestarts: 0,
      metricsServer: false,
    };
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <PodsByNode k={k} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText("vega").closest("summary")).toHaveTextContent("control plane");
    expect(screen.getByText("lyra").closest("summary")).toHaveTextContent("1 pod · 1 not ready");
    const vega = screen.getByText("vega").closest("details");
    if (!vega) throw new Error("no vega group");
    await user.click(screen.getByText("vega"));
    await user.click(within(vega).getByRole("button", { name: "Logs" }));
    expect(await screen.findByText(/line two/)).toBeInTheDocument();
    expect(urls[0]).toBe(
      "/api/cluster/logs?namespace=flux-system&pod=source-controller&container=manager&tail=300&previous=false",
    );
    await user.selectOptions(screen.getByLabelText("Container"), "sidecar");
    await user.click(screen.getByLabelText(/Previous instance/));
    expect(urls.at(-1)).toContain("container=sidecar&tail=300&previous=true");
  });
});

describe("system updates of the Pis", () => {
  const pi = (name: string, o: Partial<PiUpdate> = {}): PiUpdate => ({
    hostId: name,
    name,
    online: true,
    asleep: false,
    controlPlane: false,
    blocked: null,
    check: { ok: true, checkedAt: new Date().toISOString(), pending: 0, security: 0, removes: [], refreshError: null },
    job: null,
    ...o,
  });
  const waiting = (security: number, refreshError: string | null = null): PiUpdate["check"] => ({
    ok: true,
    checkedAt: new Date().toISOString(),
    pending: 42,
    security,
    removes: [],
    refreshError,
  });
  const off = { online: false, asleep: true, check: null };
  const at = new Date().toISOString();

  const noDrift: PackageDrift = { compared: [], notCompared: [], shared: 0, packages: [] };
  function show(pis: PiUpdate[], drift = noDrift) {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === "POST") calls.push({ url, body: typeof init.body === "string" ? init.body : "" });
        const body = url === "/api/cluster/updates" || url.endsWith("/cancel") ? { pis, drift } : { hosts: [] };
        return Promise.resolve(new Response(JSON.stringify(body)));
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <ToastProvider>
            <PiUpdates />
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return calls;
  }

  it("updates only what is on and has something waiting, and offers the sleeping ones apart", async () => {
    const calls = show([
      pi("lyra", { check: waiting(11) }),
      pi("mira"),
      pi("perseus", off),
      pi("sirius", off),
      pi("vega", { controlPlane: true, check: waiting(12) }),
    ]);
    expect(await screen.findByText("42 packages, 12 security")).toBeInTheDocument();
    expect(screen.getByText("Nothing waiting")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update mira" })).toBeNull();
    expect(screen.getByText(/Off on purpose, not checked: perseus, sirius/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Update lyra, vega" }));
    await userEvent.click(screen.getByRole("button", { name: "Update the 2 others when next on" }));
    expect(calls.map((c) => JSON.parse(c.body))).toEqual([
      { input: { hostIds: ["lyra", "vega"] } },
      { input: { hostIds: ["perseus", "sirius"] } },
    ]);
  });

  it("never shows a failure or an old list as up to date", async () => {
    show([
      pi("lyra", { job: { state: "failed", at, log: "E: broken" } }),
      pi("mira", {
        check: { ok: true, checkedAt: at, pending: 0, security: 0, removes: [], refreshError: "E: offline" },
      }),
      pi("perseus", { ...off, job: { state: "failed", at, log: "half installed" } }),
      pi("sirius", { check: { ok: false, error: "no apt" } }),
      pi("norma", { online: false, check: null }),
      pi("vega", { blocked: { reason: "vega needs daemon 0.1.7 or newer (it runs 0.1.6).", oldDaemon: true } }),
    ]);
    const row = async (name: string) => within((await screen.findByText(name)).closest("li") ?? document.body);
    expect((await row("lyra")).getByText(/Update failed/)).toBeInTheDocument();
    expect((await row("lyra")).getByText("E: broken")).toBeInTheDocument();
    expect((await row("mira")).getByText(/more may be waiting/)).toBeInTheDocument();
    expect((await row("mira")).queryByText("Nothing waiting")).toBeNull();
    expect((await row("perseus")).getByRole("button", { name: "Try the update of perseus again" })).toBeInTheDocument();
    expect((await row("sirius")).getByText(/Could not check: no apt/)).toBeInTheDocument();
    expect((await row("norma")).getByText("Not checked: it is not answering.")).toBeInTheDocument();
    expect((await row("vega")).queryByRole("button")).toBeNull();
  });

  it("says why a waiting update does not start", async () => {
    show([
      pi("perseus", {
        blocked: { reason: "perseus does not accept updates from Overwatch.", oldDaemon: false },
        job: { state: "waiting", at, log: "" },
      }),
    ]);
    expect(await screen.findByText(/does not accept updates/)).toBeInTheDocument();
  });

  it("says which Pis have older packages, and never calls Pis it did not compare the same", async () => {
    const pis = [pi("lyra"), pi("vega"), pi("perseus", off)];
    const both = [
      { name: "lyra", behind: 0 },
      { name: "vega", behind: 0 },
    ];
    show(pis, {
      compared: [{ name: "lyra", behind: 1 }, ...both.slice(1)],
      notCompared: ["perseus"],
      shared: 600,
      packages: [
        {
          name: "openssl",
          versions: [
            { version: "3.5.4-1", on: ["vega"] },
            { version: "3.5.1-1", on: ["lyra"] },
          ],
        },
      ],
    });
    expect(await screen.findByText("1 of 600 packages differ")).toBeInTheDocument();
    expect(screen.getByText(/Older versions on lyra \(1\)\.$/)).toBeInTheDocument();
    expect(screen.getByText(/Not compared, no current package list: perseus\./)).toBeInTheDocument();
    expect(screen.getByRole("row", { name: /openssl 3\.5\.4-1 on vega\s*3\.5\.1-1 on lyra/ })).toBeInTheDocument();
    cleanup();
    show(pis, { compared: both, notCompared: ["perseus"], shared: 600, packages: [] });
    expect(await screen.findByText("The same")).toBeInTheDocument();
    cleanup();
    show(pis, { ...noDrift, notCompared: ["lyra", "vega", "perseus"] });
    expect(await screen.findByText(/Nothing to compare yet/)).toBeInTheDocument();
    expect(screen.queryByText("The same")).toBeNull();
  });

  it("lets a waiting update be taken back, not one that runs", async () => {
    const calls = show([
      pi("lyra", { check: waiting(1), job: { state: "running", at, log: "" } }),
      pi("perseus", { ...off, job: { state: "waiting", at, log: "" } }),
    ]);
    expect(await screen.findByText(/Installing updates, started/)).toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Take back the update of perseus" }));
    expect(calls).toMatchObject([{ url: "/api/cluster/updates/perseus/cancel" }]);
  });
});
