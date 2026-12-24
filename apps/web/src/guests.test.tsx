import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { GuestRows } from "./pages/Hosts.tsx";
import { NotMonitored } from "./onboarding.tsx";

const guest = (vmid: number, name: string, status: string) => ({
  vmid,
  type: "lxc" as const,
  name,
  node: "proxmox",
  status,
  template: false,
  cpu: 0.25,
  maxcpu: 2,
  mem: 512,
  maxmem: 1024,
  disk: 0,
  maxdisk: 1,
  netin: 0,
  netout: 0,
  uptime: 3600,
  tags: [],
});

afterEach(() => vi.unstubAllGlobals());

describe("guests and network devices", () => {
  it("folds a node's guests under it with their state", () => {
    render(
      <MemoryRouter>
        <ul>
          <GuestRows guests={[guest(620, "authentik", "running"), guest(628, "bentopdf", "stopped")]} />
        </ul>
      </MemoryRouter>,
    );
    expect(screen.getByText("2 containers and VMs")).toBeInTheDocument();
    expect(screen.getByText("· 1 running")).toBeInTheDocument();
    expect(screen.getByText("LXC 620")).toBeInTheDocument();
    expect(screen.getByLabelText("authentik CPU")).toBeInTheDocument();
    expect(screen.queryByLabelText("bentopdf CPU")).not.toBeInTheDocument();
  });

  it("lists DHCP-only devices apart, without an install command", async () => {
    const item = (name: string, kind: "candidate" | "device") => ({
      key: `h:${name}`,
      name,
      sources: ["kea"],
      addresses: ["10.100.220.25"],
      macs: [],
      os: null,
      kind,
      suggestedRoles: kind === "device" ? [] : ["server"],
      installCommand: kind === "device" ? null : "curl -fsSL https://ow/install.sh | sh",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ items: [item("nas", "candidate"), item("anker-plug", "device")] })),
        ),
      ),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <NotMonitored />
      </QueryClientProvider>,
    );
    const devices = (await screen.findByText(/^Network devices/)).closest("details");
    if (!devices) throw new Error("no devices disclosure");
    expect(within(devices).getByText("anker-plug")).toBeInTheDocument();
    expect(within(devices).queryByRole("button", { name: "Copy install command" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Copy install command" })).toHaveLength(1);
  });
});
