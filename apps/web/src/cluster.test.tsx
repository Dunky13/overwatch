import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { compareK3s, LabelSelector } from "@overwatch/protocol";
import { PodsByNode, selects } from "./pages/Cluster.tsx";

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
        <PodsByNode k={k} />
      </QueryClientProvider>,
    );
    expect(screen.getByText("vega").closest("summary")).toHaveTextContent("control plane");
    expect(screen.getByText("lyra").closest("details")).toHaveAttribute("open"); // has a pod not ready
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
