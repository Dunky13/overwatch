import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { AttentionItem } from "@overwatch/protocol";
import { MemoryRouter, Route, Routes } from "react-router";
import { hostDetails, hostSummaries } from "./demo/fixtures.ts";
import { homelab, overview } from "./demo/fixtures-integrations.ts";
import { mockResponse } from "./demo/mock.ts";
import { aboutHost } from "./machines.ts";
import { HostDetailPage } from "./pages/Hosts.tsx";
import { ToastProvider } from "./toast.tsx";

const open = (id: string, answer: typeof mockResponse = mockResponse) => {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(answer(input, init)));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter initialEntries={[`/hosts/${id}`]}>
          <Routes>
            <Route path="/hosts/:id" element={<HostDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return screen.findByRole("heading", { level: 1, name: id });
};
const headings = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);

afterEach(() => vi.unstubAllGlobals());

describe("a machine's page", () => {
  it("opens with its problems, then what runs, what lives there, and the charts", async () => {
    await open("borealis");
    expect(screen.getByText(/^Workstation, on for .*2 things to look at/)).toBeInTheDocument();
    const problems = screen.getByRole("list", { name: /most urgent first/ });
    expect(within(problems).getByRole("link", { name: /\/data is 88% full/ })).toHaveAttribute(
      "href",
      expect.stringContaining("/storage?disk="),
    );
    // About this page itself: a button for what to do, not a link back to where you are.
    expect(within(problems).queryByRole("link", { name: /daemon 0\.1\.9 is outdated/ })).toBeNull();
    expect(await within(problems).findByRole("button", { name: /Update the daemon/ })).toBeInTheDocument();
    expect(within(problems).getByRole("link", { name: "Compare" })).toHaveAttribute("href", "#agent-config");
    const order = headings();
    const at = (title: string) => order.indexOf(title);
    expect(at("Running now")).toBeGreaterThanOrEqual(0);
    expect(at("Running now")).toBeLessThan(at("What lives here"));
    expect(at("What lives here")).toBeLessThan(at("History"));
    expect(at("History")).toBeLessThan(at("Disks"));
    expect(screen.getByText("cargo test --workspace")).toBeInTheDocument();
    // Another machine's work is not here.
    expect(screen.queryByText("pnpm test --filter web")).toBeNull();
  });

  it("shows the containers of a Proxmox server", async () => {
    await open("cirrus");
    expect(await screen.findByRole("link", { name: /^wiki/ })).toHaveAttribute("href", "/homelab/guests/102");
    expect(screen.queryByRole("link", { name: /^vault/ })).toBeNull();
  });

  it("never calls a silent machine all good, nor shows its last numbers as current", async () => {
    await open("fjord", (input, init) =>
      String(input).startsWith("/api/overview")
        ? Response.json({ ...overview, attention: [] })
        : mockResponse(input, init),
    );
    expect(screen.getByText("Server.")).toBeInTheDocument();
    expect(screen.getByText(/what it last reported/)).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Right now" })).toBeNull();
  });

  it("says so when it could not be checked", async () => {
    await open("dune", (input, init) =>
      String(input).startsWith("/api/overview")
        ? Response.json({ statusCode: 500, error: "x", message: "x" }, { status: 500 })
        : mockResponse(input, init),
    );
    expect(screen.getByText(/Not everything is checked/)).toBeInTheDocument();
    expect(screen.queryByText(/All good/)).toBeNull();
  });

  it("does not say all good about a part it could not read, or with a security notice open", async () => {
    await open("dune", (input, init) =>
      String(input).startsWith("/api/hosts/dune")
        ? Response.json({ ...hostDetails.dune, projects: { ok: false, error: "timeout" } })
        : mockResponse(input, init),
    );
    expect(screen.getByText(/Could not be read: its projects/)).toBeInTheDocument();
    expect(screen.queryByText(/All good/)).toBeNull();
    cleanup();
    const notice = {
      key: "n",
      kind: "host",
      severity: "warn",
      subject: "dune",
      title: "SSH allows passwords",
      detail: "",
      vmid: null,
      acknowledged: false,
      host: { id: "dune", check: "ssh" },
    };
    await open("dune", (input, init) =>
      String(input) === "/api/homelab" ? Response.json({ ...homelab, findings: [notice] }) : mockResponse(input, init),
    );
    expect(screen.getByText(/1 security notice\./)).toBeInTheDocument();
    expect(screen.queryByText(/All good/)).toBeNull();
  });

  it("takes in what is about its Proxmox storage and its place in the cluster", () => {
    const cirrus = hostSummaries.find((h) => h.id === "cirrus")!;
    const it = (id: string, host?: string): AttentionItem => ({
      id,
      severity: "warn",
      kind: "x",
      title: id,
      detail: "",
      source: { type: "integration", id, href: "/" },
      ...(host ? { host: { id: host, name: host } } : {}),
    });
    const all = [
      it("disk:pve:cirrus:local"),
      it("disk:pve:cumulus:local"),
      it("k3s-node:cirrus"),
      it("disk:cirrus:/", "cirrus"),
      it("disk:atlas:/", "atlas"),
      it("homelab:app-updates"),
      it("backups-run-failed:cirrus:UPID:x"),
      { ...it("ts-key:1"), hosts: ["cirrus"] },
      { ...it("pi-security-updates"), hosts: ["dune", "ember"] },
    ];
    expect(aboutHost(all, cirrus).map((i) => i.id)).toEqual([
      "disk:pve:cirrus:local",
      "k3s-node:cirrus",
      "disk:cirrus:/",
      "backups-run-failed:cirrus:UPID:x",
      "ts-key:1",
    ]);
  });
});
