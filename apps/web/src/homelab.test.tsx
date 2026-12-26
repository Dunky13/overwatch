import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { z } from "zod";
import type { AlignmentView, Finding, GuestUpdateView, HomelabView, LaneView } from "@overwatch/protocol";
import { HomelabPage } from "./pages/Homelab.tsx";
import { GuestDetail } from "./pages/HomelabGuest.tsx";
import { backupState } from "./backups.ts";
import { ContainerForm } from "./pages/NewContainer.tsx";
import { AlignmentTab } from "./pages/HomelabAlignment.tsx";
import { SecurityTab } from "./pages/HomelabSecurity.tsx";
import { UpdatesTab } from "./pages/HomelabUpdates.tsx";
import { WakeSection } from "./pages/WakeDevices.tsx";
import { ToastProvider } from "./toast.tsx";

const PLAN = "6f1c1e0e-0000-4000-8000-000000000000";
const plan = {
  id: PLAN,
  actionId: "device.wake",
  title: "Plan",
  createdAt: "2026-12-14T10:00:00.000Z",
  expiresAt: "2026-12-14T10:15:00.000Z",
  input: {},
  confirm: "gaming-pc",
  reclaim: null,
  warnings: [],
  steps: [],
  status: "planned",
  execution: null,
};
const noAlignment: AlignmentView = { guests: [], leftovers: [], notChecked: [], unapplied: [], following: true };
const Where = () => <output>{useLocation().search}</output>;

// Answers every request; `sent` keeps the bodies per path.
function show(ui: ReactNode, answer: (path: string) => unknown = () => plan, at = "/") {
  const sent: { path: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      if (init?.method === "POST") sent.push({ path, body: z.json().parse(JSON.parse(z.string().parse(init.body))) });
      const body = path.startsWith("/api/catalog")
        ? { apps: [{ slug: "jellyfin", name: "Jellyfin", description: "Media", type: "ct", port: 8096 }] }
        : answer(path);
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <MemoryRouter initialEntries={[at]}>
          <Routes>
            <Route path="/" element={ui} />
            <Route path="/actions" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return sent;
}
afterEach(() => vi.unstubAllGlobals());

const lane = (over: Partial<LaneView>): LaneView => ({
  node: "proxmox",
  vlan: 6,
  bridge: "vmbr2",
  subnet: "10.100.6.0/24",
  next: { ctid: 606, ip: "10.100.6.6", mac: "02:ab:cd:00:06:06", reclaims: null },
  apps: ["jellyfin", "grafana"],
  unavailable: null,
  ...over,
});

describe("new container", () => {
  it("shows what the container gets on the picked host and plans exactly that", async () => {
    const sent = show(
      <ContainerForm
        lanes={[
          lane({ node: "offline", unavailable: "offline has no Overwatch daemon." }),
          lane({}),
          lane({
            node: "pve2",
            vlan: 8,
            next: { ctid: 804, ip: "10.100.8.4", mac: "02:ab:cd:00:08:04", reclaims: null },
          }),
        ]}
      />,
    );
    const user = userEvent.setup();
    expect(screen.getByRole("radio", { name: /offline/ })).toBeDisabled();
    expect(screen.getByText("606")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /pve2/ }));
    expect(screen.getByText("02:ab:cd:00:08:04")).toBeInTheDocument();
    await user.type(screen.getByLabelText("App"), "jellyfin");
    expect(screen.getByLabelText("Hostname")).toHaveValue("jellyfin");
    expect(await screen.findByPlaceholderText("8096 (default)")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Review the plan" }));
    expect(await screen.findByText(`?plan=${PLAN}`)).toBeInTheDocument();
    expect(sent).toEqual([
      {
        path: "/api/actions/community-scripts.launch/plan",
        body: { input: { node: "pve2", app: "jellyfin", hostname: "jellyfin", exposure: "gated" } },
      },
    ]);
  });

  it("explains what is missing before it asks the hub", async () => {
    const sent = show(<ContainerForm lanes={[lane({})]} />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("App"), "grafana");
    await user.clear(screen.getByLabelText("Hostname"));
    await user.click(screen.getByRole("button", { name: "Review the plan" }));
    expect(screen.getByText("Use lowercase letters, digits and dashes")).toBeInTheDocument();
    expect(screen.getByText("This app has no known port: fill it in")).toBeInTheDocument();
    expect(screen.getByLabelText("Hostname")).toHaveFocus();
    expect(sent).toEqual([]);
    // A port typed for a published app does not block one that is not published.
    await user.type(screen.getByLabelText("Hostname"), "grafana");
    await user.type(screen.getByLabelText("Port the app listens on"), "99999");
    await user.click(screen.getByRole("radio", { name: /Not published/ }));
    await user.click(screen.getByRole("button", { name: "Review the plan" }));
    expect(sent).toMatchObject([{ body: { input: { app: "grafana", exposure: "none" } } }]);
  });
});

const update = (vmid: number, over: Partial<GuestUpdateView> = {}): GuestUpdateView => ({
  vmid,
  node: "proxmox",
  name: `ct${vmid}`,
  checkedAt: new Date().toISOString(),
  os: { id: "debian", pending: 0, security: 0, listsAt: new Date().toISOString(), rebootRequired: false },
  app: null,
  error: null,
  latest: null,
  appUpdate: false,
  ...over,
});
const os = (pending: number, security: number, listsAt = new Date().toISOString()) => ({
  id: "debian",
  pending,
  security,
  listsAt,
  rebootRequired: false,
});

describe("updates", () => {
  it("plans one update for the ticked containers and says which nodes are not checked", async () => {
    const sent = show(
      <UpdatesTab
        updates={{
          guests: [
            update(601),
            update(602, { os: os(3, 0) }),
            update(603, { os: os(9, 5) }),
            // Nothing known to be waiting, but nobody refreshed its lists for months.
            update(604, { os: os(0, 0, "2026-01-01T00:00:00.000Z") }),
          ],
          unchecked: [{ node: "pve2", guests: 4, reason: "pve2 has no Overwatch daemon." }],
        }}
      />,
    );
    const user = userEvent.setup();
    expect(screen.getByRole("note")).toHaveTextContent("4 containers on pve2 not checked.");
    expect(screen.getByText(/so more may be waiting/)).toBeInTheDocument();
    expect(screen.getByText("Nothing waiting (1)")).toBeInTheDocument();
    // Nothing is ticked for you: updating one container never takes the others along.
    expect(screen.getByRole("button", { name: "Update packages" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: "Select all 3" }));
    await user.click(screen.getByRole("checkbox", { name: /ct602/ }));
    await user.click(screen.getByRole("button", { name: "Update packages in 2" }));
    expect(await screen.findByText(`?plan=${PLAN}`)).toBeInTheDocument();
    expect(sent[0]).toEqual({
      path: "/api/actions/guest.update/plan",
      body: { input: { vmids: [603, 604], scope: "os" } },
    });
  });

  it("lists every run in progress, and what went wrong until those containers were updated after all", async () => {
    const run = (n: number, vmid: number, status: "executing" | "succeeded" | "failed", minAgo = 0) => {
      const at = new Date(Date.now() - minAgo * 60_000).toISOString();
      return {
        ...plan,
        id: PLAN.replace(/.$/, String(n)),
        actionId: "guest.update",
        title: `Run ${n}`,
        status,
        steps: [
          {
            id: `update-${vmid}`,
            description: "",
            request: { kind: "executor", hostId: "h", spec: { kind: "guest.update", vmid, scope: "os" } },
          },
        ],
        execution: {
          planId: PLAN,
          dryRun: false,
          status: status === "executing" ? "running" : status,
          steps:
            status === "executing"
              ? []
              : [
                  {
                    stepId: `update-${vmid}`,
                    status: status === "failed" ? "failed" : "ok",
                    startedAt: at,
                    finishedAt: at,
                  },
                ],
          startedAt: at,
          finishedAt: status === "executing" ? null : at,
        },
      };
    };
    // Newest plan first: 603 failed and was done later; 604 was planned earlier than its success but failed after it.
    const plans = [
      run(1, 601, "executing"),
      run(2, 602, "executing"),
      run(3, 603, "succeeded", 5),
      run(6, 604, "succeeded", 5),
      run(4, 604, "failed", 1),
      run(5, 603, "failed", 9),
    ];
    show(<UpdatesTab updates={{ guests: [update(601)], unchecked: [] }} />, () => ({ plans }));
    await screen.findByText(/Run 1/);
    expect(screen.getAllByRole("note").map((n) => n.textContent)).toEqual([
      "An update is running. Run 1See progress",
      "An update is running. Run 2See progress",
      expect.stringMatching(/^An update went wrong\. Run 4, .*See why$/),
    ]);
  });
});

const finding = (over: Partial<Finding>): Finding => ({
  key: "open:git.example.net",
  kind: "open",
  subject: "git.example.net",
  vmid: null,
  severity: "warn",
  title: "git.example.net has no access list",
  detail: "Anyone can reach it.",
  acknowledged: false,
  ...over,
});

describe("security notices", () => {
  it("lists a problem once for all machines that have it, and names the machine inside", async () => {
    const on = (id: string, check: string): Finding => ({
      key: `host:${id}:${check}`,
      kind: "host",
      subject: id,
      vmid: null,
      host: { id, check },
      severity: "warn",
      title: `${id}: ${check}`,
      detail: "Found: x.",
      acknowledged: false,
    });
    show(
      <SecurityTab
        findings={[on("vega", "SSH accepts passwords"), on("lyra", "SSH accepts passwords")]}
        missing={[]}
      />,
    );
    expect(screen.getByRole("heading", { name: "Your machines (2)" })).toBeInTheDocument();
    const group = screen.getByText("SSH accepts passwords (2)").closest("details")!;
    expect(within(group).getByText("vega")).toBeInTheDocument();
    expect(within(group).getAllByRole("link", { name: "Open the machine", hidden: true })[1]).toHaveAttribute(
      "href",
      "/hosts/lyra",
    );
  });
  it("never reads as all clear while a source has no data", () => {
    show(<SecurityTab findings={[]} missing={["OPNsense"]} />);
    expect(screen.getByRole("note")).toHaveTextContent("No current data from OPNsense.");
    expect(screen.queryByText("Nothing to fix")).toBeNull();
  });

  it("says so when a source is unreachable or Caddy could not be read, though old data is there", async () => {
    const detail = (id: string, status: string, data: unknown) => ({
      status: { id, name: id, status, pollIntervalSec: 60, lastPollAt: null, lastError: null, reason: null },
      snapshot: data ? { id, data } : null,
    });
    show(
      <HomelabPage />,
      (path) => {
        if (path === "/api/homelab")
          return {
            lanes: [],
            updates: { guests: [], unchecked: [] },
            findings: [],
            securityUnchecked: [],
            devices: [],
            suggestions: [],
            alignment: noAlignment,
          };
        if (path.endsWith("/proxmox"))
          return detail("proxmox", "error", { nodes: [], guests: [], storage: [], tasks: [], nextId: null });
        if (path.endsWith("/opnsense"))
          return detail("opnsense", "ok", {
            system: { name: null, version: null },
            firmware: { status: "none", message: null, updatesAvailable: false, needsReboot: false },
            gateways: [],
            interfaces: [],
            keaLeases: [],
            keaReservations: [],
            unboundOverrides: [],
            caddy: { domains: [], subdomains: [], handles: [], accessLists: [] },
            services: [{ name: "caddy", description: null, running: true }],
          });
        return detail(path.split("/").at(-1) ?? "", "not-configured", null);
      },
      "/#security",
    );
    expect(await screen.findByText(/Proxmox \(unreachable, showing its last reading\), Caddy \(/)).toBeInTheDocument();
    expect(screen.queryByText("Nothing to fix")).toBeNull();
  });

  it("opens the one notice a link from Home points at", () => {
    const list = [finding({}), finding({ key: "s", kind: "service", title: "Maltrail is stopped" })];
    show(<SecurityTab findings={list} missing={[]} />, undefined, "/?show=service#security");
    const open = (title: string) => screen.getByText(title).closest("details")?.open;
    expect(open("Maltrail is stopped")).toBe(true);
    expect(open("git.example.net has no access list")).toBe(false);
  });

  it("marks a notice as intended and keeps the accepted ones apart", async () => {
    const sent = show(
      <SecurityTab
        findings={[
          finding({}),
          finding({ key: "privileged:649", kind: "privileged", title: "recipes", acknowledged: true }),
        ]}
        missing={[]}
      />,
      () => ({
        lanes: [],
        updates: { guests: [], unchecked: [] },
        findings: [],
        securityUnchecked: [],
        devices: [],
        suggestions: [],
        alignment: noAlignment,
      }),
    );
    expect(screen.getByText("Marked as intended (1)")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: /This is intended: git/ }));
    expect(sent).toEqual([
      { path: "/api/homelab/findings", body: { key: "open:git.example.net", acknowledged: true } },
    ]);
  });
});

describe("Wake-on-LAN", () => {
  const device = { id: "d1", name: "gaming-pc", mac: "2c:f0:5d:11:22:33", ip: "10.100.40.42", relay: "proxmox" };

  it("wakes with one click and reports what really happened", async () => {
    const result = { planId: PLAN, dryRun: false, startedAt: plan.createdAt, finishedAt: null };
    const step = { stepId: "wake", startedAt: null, finishedAt: null };
    let status = "succeeded";
    const sent = show(<WakeSection devices={[device]} suggestions={[]} />, (path) =>
      path.endsWith("/execute")
        ? {
            ...result,
            status,
            steps: [status === "failed" ? { ...step, status: "failed", error: "no route" } : { ...step, status: "ok" }],
          }
        : plan,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Wake gaming-pc" }));
    expect(await screen.findByText(/Wake packet sent to gaming-pc/)).toBeInTheDocument();
    expect(sent[1]).toEqual({ path: `/api/actions/plans/${PLAN}/execute`, body: { confirmation: "gaming-pc" } });
    status = "failed";
    await user.click(screen.getByRole("button", { name: "Wake gaming-pc" }));
    expect(await screen.findByText("gaming-pc was not woken: no route")).toBeInTheDocument();
  });

  it("wakes a suggested device in one click, saving it first", async () => {
    const seen = { name: device.name, ip: device.ip, mac: device.mac, vendor: null };
    const sent = show(<WakeSection devices={[]} suggestions={[seen]} />, (path) =>
      path === "/api/homelab/devices"
        ? {
            lanes: [],
            updates: { guests: [], unchecked: [] },
            findings: [],
            devices: [device],
            suggestions: [],
            alignment: noAlignment,
            securityUnchecked: [],
          }
        : path.endsWith("/execute")
          ? {
              planId: PLAN,
              dryRun: false,
              startedAt: plan.createdAt,
              finishedAt: null,
              status: "succeeded",
              steps: [],
            }
          : plan,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Wake gaming-pc" }));
    expect(await screen.findByText(/Wake packet sent to gaming-pc/)).toBeInTheDocument();
    expect(sent.map((x) => x.path)).toEqual([
      "/api/homelab/devices",
      "/api/actions/device.wake/plan",
      `/api/actions/plans/${PLAN}/execute`,
    ]);
  });

  it("does not offer to wake a device no host can reach", () => {
    show(<WakeSection devices={[{ ...device, relay: null }]} suggestions={[]} />);
    expect(screen.getByRole("button", { name: "Wake gaming-pc" })).toBeDisabled();
    expect(screen.getByText(/No online machine with Overwatch is on its network/)).toBeInTheDocument();
  });
});

describe("container page", () => {
  const guest = {
    vmid: 641,
    type: "lxc" as const,
    name: "notes",
    node: "pve",
    status: "running",
    template: false,
    cpu: 0,
    maxcpu: 1,
    mem: 0,
    maxmem: 1,
    disk: 0,
    maxdisk: 1,
    netin: 0,
    netout: 0,
    uptime: 90_000,
    tags: [],
    config: { unprivileged: true, onboot: true, bridge: "vmbr2", vlan: 6, mac: null, ip: "10.100.6.41" },
  };
  const backup = {
    vmid: 641,
    lastOkAt: null,
    lastOkStorage: null,
    lastAttempt: null,
    job: "none" as const,
    known: true,
  };
  const p = {
    nodes: [],
    guests: [guest],
    storage: [],
    tasks: [],
    nextId: null,
    backups: { jobs: [], guests: [backup], historySince: null, lastRuns: [], errors: [] },
  };
  const opn = (sites: { fqdn: string; upstreams: { host: string; port: string | null }[]; gate: string | null }[]) => ({
    system: { name: null, version: null },
    firmware: { status: "none", message: null, updatesAvailable: false, needsReboot: false },
    gateways: [],
    interfaces: [],
    keaLeases: [],
    keaReservations: [],
    unboundOverrides: [],
    caddy: { domains: [], subdomains: [], handles: [], accessLists: [], sites },
    services: [],
  });
  const checks = () => within(screen.getByRole("list", { name: "How it is doing" })).getAllByRole("listitem");

  it("answers updates, backup and exposure for one container", () => {
    const site = { fqdn: "notes.example.net", upstreams: [{ host: "10.100.6.41", port: "80" }], gate: null };
    const lab = {
      lanes: [],
      updates: { guests: [{ ...update(641), name: "notes", os: os(3, 1) }], unchecked: [] },
      findings: [],
      devices: [],
      suggestions: [],
      alignment: noAlignment,
      securityUnchecked: [],
    };
    show(<GuestDetail g={guest} p={p} opn={opn([site])} lab={lab} />);
    const text = checks().map((c) => c.textContent);
    // What needs attention stands above what is fine.
    expect(text.at(-1)).toContain("Running");
    expect(text[0]).toContain("3 packages, 1 security waiting");
    expect(text[1]).toContain("Never backed up, as far as Proxmox remembers, in no scheduled job.");
    expect(text[2]).toContain("notes.example.net: open to everyone, no access list");
    expect(screen.getByRole("button", { name: "Update system packages" })).toBeEnabled();
  });

  const spoken = () => checks().map((c) => c.querySelector(".sr-only")?.textContent);
  const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const lab = (over: Partial<HomelabView> = {}): HomelabView => ({
    lanes: [],
    updates: { guests: [update(641)], unchecked: [] },
    findings: [],
    devices: [],
    suggestions: [],
    alignment: noAlignment,
    securityUnchecked: [],
    ...over,
  });
  const withBackup = (over: object) => ({ ...p, backups: { ...p.backups, guests: [{ ...backup, ...over }] } });
  const site = (host: string, gate: string | null) => ({
    fqdn: "notes.example.net",
    upstreams: [{ host, port: "80" }],
    gate,
  });

  it("reads as good only when everything was checked and is fine", () => {
    const good = withBackup({ lastOkAt: day(1), lastAttempt: { at: day(1), ok: true }, job: "enabled" });
    show(<GuestDetail g={guest} p={good} opn={opn([site("10.100.6.41", "LAN")])} lab={lab()} />);
    expect(spoken()).toEqual([": Good", ": Good", ": Good", ": Good"]);
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("does not hide a failed attempt or a job that is off behind an older good backup", () => {
    const failed = withBackup({
      lastOkAt: day(3),
      lastOkStorage: "nas",
      lastAttempt: { at: day(1), ok: false },
      job: "disabled",
    });
    show(<GuestDetail g={guest} p={failed} opn={opn([])} lab={lab()} />);
    expect(checks()[0]).toHaveTextContent(/Backup: Needs attention.*The backup 1d ago failed/);
    expect(within(checks()[0] ?? document.body).getByRole("button", { name: /^Back up now/ })).toBeEnabled();
    // What the job list says stays certain when part of the history could not be read.
    expect(backupState({ ...backup, lastOkAt: day(1), job: "disabled", known: false })).toEqual({
      tone: "warn",
      problem: "Backup job is off",
    });
  });

  it("says so when a source is down, a check is old or the state is unknown", () => {
    const old = lab({ updates: { guests: [update(641, { checkedAt: day(12) })], unchecked: [] } });
    show(
      <GuestDetail
        g={{ ...guest, status: "unknown" }}
        p={p}
        opn={opn([site("10.100.6.41", "LAN")])}
        opnDown
        lab={old}
      />,
    );
    expect(spoken()).toEqual([": Needs attention", ": Needs attention", ": Not known", ": Not known"]);
    expect(screen.getByRole("note")).toHaveTextContent("OPNsense cannot be reached");
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
  });

  it("has its address and routes, and says how to solve what Home found", () => {
    const align: HomelabView["alignment"] = {
      ...noAlignment,
      guests: [
        {
          vmid: 641,
          name: "notes",
          node: "pve",
          status: "stopped",
          mac: null,
          ip: null,
          routes: [],
          problems: [{ title: "Reserved as old", detail: "Should say notes.", fix: null, effect: "none" }],
        },
      ],
    };
    const stopped = {
      id: "guest-stopped:641",
      severity: "warn" as const,
      kind: "guest-stopped",
      title: "",
      detail: "",
      source: { type: "guest" as const, id: "641", href: "/" },
    };
    show(
      <GuestDetail
        g={{ ...guest, status: "stopped" }}
        p={p}
        opn={opn([])}
        lab={lab({ alignment: align })}
        attention={[stopped]}
      />,
    );
    const text = checks().map((c) => c.textContent);
    expect(text[0]).toMatch(/It ran yesterday, and does not now.*Start it, or leave it off/);
    expect(text.join()).toContain("Reserved as old. Should say notes.");
    expect(screen.getByRole("link", { name: "Choose what to fix" })).toHaveAttribute("href", "/homelab#alignment");
  });

  it("finds a site by the container's name and accepts one marked as intended", () => {
    const notice = finding({ subject: "notes.example.net", vmid: 641, acknowledged: true });
    show(<GuestDetail g={guest} p={p} opn={opn([site("notes.lan", null)])} lab={lab({ findings: [notice] })} />);
    expect(checks()[3]).toHaveTextContent(/Note.*no access list \(marked as intended\)/);
  });

  it("does not claim there is no site when one goes to an unknown name", () => {
    const own = site("10.100.6.41", "LAN");
    show(<GuestDetail g={guest} p={p} opn={opn([own, site("other.lan", null)])} lab={lab()} />);
    expect(checks()[3]).toHaveTextContent(/Not known.*Caddy also sends 1 site to a hostname/);
  });

  it("does not doubt a site that goes to another known container", () => {
    const two = { ...p, guests: [guest, { ...guest, vmid: 615, name: "other" }] };
    show(<GuestDetail g={guest} p={two} opn={opn([site("other.lan", "LAN")])} lab={lab()} />);
    expect(checks()[3]).toHaveTextContent(/Good.*No web address in Caddy/);
  });

  it("does not call unread packages, an old app check or a partly read history fine", () => {
    const u = update(641, {
      os: null,
      checkedAt: day(3),
      app: { slug: "notes", version: "1.0", repo: null },
      latest: { version: "1.0", url: "https://example.net" },
    });
    const partly = withBackup({
      lastOkAt: day(1),
      lastAttempt: { at: day(1), ok: true },
      job: "enabled",
      known: false,
    });
    show(<GuestDetail g={guest} p={partly} opn={opn([])} lab={lab({ updates: { guests: [u], unchecked: [] } })} />);
    expect(spoken()).toEqual([": Good", ": Not known", ": Not known", ": Not known", ": Good"]);
  });

  it("never calls something fine that it could not check", () => {
    show(<GuestDetail g={guest} p={{ ...p, backups: undefined }} opn={null} lab={undefined} />);
    expect(checks().map((c) => c.querySelector(".sr-only")?.textContent)).toEqual([
      ": Good",
      ": Not known",
      ": Not known",
      ": Not known",
    ]);
  });
});

describe("Alignment", () => {
  const problem = (
    title: string,
    fix: AlignmentView["guests"][number]["problems"][number]["fix"],
    effect = "none",
  ) => ({
    title,
    detail: "why",
    fix,
    effect: effect === "delete" ? ("delete" as const) : effect === "restart" ? ("restart" as const) : ("none" as const),
  });
  const view: AlignmentView = {
    ...noAlignment,
    guests: [
      {
        vmid: 640,
        name: "documents",
        node: "pve",
        status: "stopped",
        mac: "02:ab:cd:00:06:40",
        ip: "10.100.6.40",
        routes: [
          {
            uuid: "h1",
            subdomain: "s1",
            fqdn: "docs.example.net",
            hosts: ["10.100.6.40"],
            port: "8000",
            on: false,
            siteOn: true,
            live: false,
            held: true,
            own: false,
          },
        ],
        problems: [
          problem("Reserved as old-name", { kind: "rename-reservation", uuid: "r1" }),
          problem("Network differs from its ID", { kind: "set-network", vmid: 640 }, "restart"),
        ],
      },
    ],
    leftovers: [
      {
        what: "route",
        name: "old.example.net",
        problem: problem("Points at nothing", { kind: "delete-route", uuid: "h2" }, "delete"),
      },
    ],
  };

  it("selects only what neither deletes nor restarts, and sends what is ticked", async () => {
    const sent = show(<AlignmentTab view={view} />);
    expect(screen.getByRole("checkbox", { name: /Reserved as old-name/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Network differs/ })).not.toBeChecked();
    const remove = screen.getByRole("checkbox", { name: /Points at nothing/ });
    expect(remove).not.toBeChecked();
    expect(screen.getByText("off until it runs")).toBeInTheDocument();
    await userEvent.click(remove);
    await userEvent.click(screen.getByRole("button", { name: "Align 2 selected" }));
    expect(sent).toEqual([
      {
        path: "/api/actions/homelab.align/plan",
        body: {
          input: {
            fixes: [
              { kind: "rename-reservation", uuid: "r1" },
              { kind: "delete-route", uuid: "h2" },
            ],
          },
        },
      },
    ]);
  });

  it("does not read as in order while something could not be checked", () => {
    show(<AlignmentTab view={{ ...noAlignment, notChecked: ["Caddy routes"] }} />);
    expect(screen.getByRole("note")).toHaveTextContent("Not checked: Caddy routes.");
    expect(screen.queryByText(/Every container matches/)).toBeNull();
  });
});
