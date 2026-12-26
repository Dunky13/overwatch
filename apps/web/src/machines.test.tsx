import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { HomelabView, HostList, Overview, ProxmoxSnapshot, type AttentionItem } from "@overwatch/protocol";
import { App } from "./App.tsx";
import { mockResponse } from "./demo/mock.ts";
import { hostSummaries } from "./demo/fixtures.ts";
import { homelab, overview, proxmox } from "./demo/fixtures-integrations.ts";
import { machines } from "./machines.ts";
import { ToastProvider } from "./toast.tsx";

const { hosts } = HostList.parse({ hosts: hostSummaries });
const pve = ProxmoxSnapshot.parse(proxmox);
const lab = HomelabView.parse(homelab);
const { attention } = Overview.parse(overview);
const all = (over: Partial<Parameters<typeof machines>[0]> = {}) => machines({ hosts, pve, lab, attention, ...over });
const named = (list: ReturnType<typeof all>, name: string) => list.find((m) => m.name === name)!;
const texts = (list: ReturnType<typeof all>, name: string) => named(list, name).needs.map((n) => n.text);
const item = (id: string, kind: string, title: string, over: Partial<AttentionItem> = {}): AttentionItem => ({
  id,
  kind,
  title,
  detail: "d",
  severity: "warn",
  source: { type: "integration", id: "x", href: "/x" },
  ...over,
});

describe("machines", () => {
  it("lists every machine and Proxmox node once, with what is wrong and without its own name", () => {
    const list = all();
    expect(list.map((m) => m.name).toSorted()).toEqual([
      "atlas",
      "borealis",
      "cirrus",
      "cumulus",
      "dune",
      "ember",
      "fjord",
    ]);
    expect(texts(list, "borealis")).toContain("/data is 88% full, 480 GB free of 4 TB");
    expect(texts(list, "borealis")).toContain("Daemon 0.1.9 is outdated");
    expect(texts(list, "fjord")).toEqual(["No report for 3 hours"]);
    expect(named(list, "cumulus")).toMatchObject({
      h: null,
      guests: [{ name: "vault" }, { name: "win-test" }, { name: "paperless" }],
    });
    // What needs you stands first.
    const quiet = list.findIndex((m) => m.needs.length === 0);
    expect(list.slice(quiet).every((m) => m.needs.length === 0)).toBe(true);
  });

  it("leaves loose ends in code to their projects", () => {
    const loose = item("dirty:atlas:/x", "uncommitted", "x: uncommitted changes", {
      host: { id: "atlas", name: "atlas" },
      path: "/x",
    });
    expect(texts(all({ attention: [loose] }), "atlas")).toEqual([]);
  });

  it("says several old daemons once, above the list", () => {
    const old = hosts.map((h) => ({ ...h, outdated: h.id === "atlas" || h.id === "borealis" }));
    expect(texts(all({ hosts: old }), "borealis")).not.toContain("Daemon 0.1.9 is outdated");
    expect(named(all({ hosts: old }), "borealis").facts).toContain("old daemon");
  });

  it("asks nothing about a machine that is off on purpose, and says so when a node is offline", () => {
    const asleep = hosts.map((h) => (h.id === "fjord" ? { ...h, asleep: true } : h));
    // What is not from its own last report still asks for you.
    const key = item("ts-key:1", "tailscale-key", "Tailscale key for fjord has expired", { hosts: ["fjord"] });
    const full = item("disk:fjord:/", "disk-full", "fjord: / is 90% full", { host: { id: "fjord", name: "fjord" } });
    expect(texts(all({ hosts: asleep, attention: [key, full] }), "fjord")).toEqual([
      "Tailscale key for fjord has expired",
    ]);
    const down = { ...pve, nodes: pve.nodes.map((n) => (n.node === "cumulus" ? { ...n, status: "offline" } : n)) };
    const tight = item("disk:pve:cumulus:local", "disk-full", "local on cumulus is 91% full", { severity: "warn" });
    expect(texts(all({ pve: down, attention: [tight] }), "cumulus")).toEqual([
      "Proxmox says it is offline",
      "local is 91% full, d",
    ]);
  });
});

it("says so when Proxmox does not see a machine that reports", () => {
  const down = { ...pve, nodes: pve.nodes.map((n) => (n.node === "cirrus" ? { ...n, status: "unknown" } : n)) };
  expect(texts(all({ pve: down, attention: [] }), "cirrus")).toContain("Proxmox says it is unknown");
});

it("does not call a machine good whose load could not be read", () => {
  const blind = hosts.map((h) => (h.id === "atlas" ? { ...h, cpuPercent: null } : h));
  expect(named(all({ hosts: blind }), "atlas").unsure).toBe(true);
});

function open(address: string, answer: typeof mockResponse = mockResponse) {
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => Promise.resolve(answer(url, init)));
  vi.stubGlobal(
    "EventSource",
    class {
      addEventListener() {}
      close() {}
    },
  );
  window.scrollTo = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter initialEntries={[address]}>
          <App />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("the Machines page", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["/storage", "Disks"],
    ["/homelab#wake", "Other devices"],
    ["/hosts#needs", "Needs you 3"],
    ["/homelab#nodes", "All 7"],
  ])("opens %s as a part of it", async (address, label) => {
    open(address);
    expect(await screen.findByRole("heading", { level: 1, name: "Machines" })).toBeInTheDocument();
    const parts = screen.getByRole("navigation", { name: "Which machines" });
    expect(await within(parts).findByRole("link", { name: label })).toHaveAttribute("aria-current", "page");
  });

  it.each([
    ["/hosts", "Disks"],
    ["/hosts", "Other devices"],
    ["/homelab#wake", /^Needs you/],
    ["/queue", "Threads"],
    ["/usage", "Every request"],
    ["/projects", /^Stale/],
  ])("keeps focus on the filter when another part of %s opens", async (address, label) => {
    open(address);
    const parts = await screen.findByRole("navigation", { name: /^(Which|Jobs|Cost)/ });
    await userEvent.click(await within(parts).findByRole("link", { name: label }));
    expect(await screen.findByRole("link", { name: label, current: "page" })).toHaveFocus();
  });

  it("moves focus to the page when a link elsewhere opens it", async () => {
    open("/hosts");
    await userEvent.click(await screen.findByRole("link", { name: "Charts" }));
    expect(document.querySelector("main")).toHaveFocus();
  });

  it("calls nothing good that was not read", async () => {
    open("/hosts", (url, init) =>
      String(url).includes("/api/overview") ? new Response("{}", { status: 500 }) : mockResponse(url, init),
    );
    expect(await screen.findByText(/What Home knows about them could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "No problem found" })).toBeNull();
    expect(screen.queryByText(": Good")).toBeNull();
  });

  it("offers one button on the row that has a fix", async () => {
    open("/hosts");
    const list = await screen.findByRole("list", { name: "Needs you" });
    expect(within(list).getAllByRole("button")).toHaveLength(1);
    expect(within(list).getByRole("button", { name: /Update the daemon.*borealis/ })).toBeInTheDocument();
  });
});
