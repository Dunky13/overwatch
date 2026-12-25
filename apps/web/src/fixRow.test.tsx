import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AttentionItem, Plan } from "@overwatch/protocol";
import { MemoryRouter } from "react-router";
import { homelab, overview, proxmox } from "./demo/fixtures-integrations.ts";
import { AttentionList } from "./pages/Overview.tsx";

const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
const item = (id: string, title: string): AttentionItem => ({
  id,
  severity: "warn",
  kind: "x",
  title,
  detail: "the detail",
  source: { type: "integration", id: "proxmox", href: "/homelab#updates" },
});
const APPS = item("homelab:app-updates", "2 apps can be updated");
const BACKUPS = item("backups-no-enabled-job", "Backups are switched off");

const plan = (over: Partial<Plan> = {}): Plan => ({
  id: "6f1c1e0e-0000-4000-8000-000000000000",
  actionId: "guest.update",
  title: "Update app of 2 containers",
  createdAt: iso(1),
  expiresAt: iso(-29),
  input: { vmids: [102, 107], scope: "app" },
  confirm: "update 2 containers",
  reclaim: null,
  warnings: ["wiki has no backup from the last 7 days."],
  steps: [102, 107].map((vmid) => ({
    id: `update-${vmid}`,
    description: `Snapshot ${vmid}`,
    request: { kind: "executor", hostId: "h", spec: { kind: "guest.update", vmid, scope: "app" } },
  })),
  status: "planned",
  execution: null,
  ...over,
});
const ok = (vmid: number, minAgo: number) => ({
  stepId: `update-${vmid}`,
  status: "ok" as const,
  startedAt: iso(minAgo + 1),
  finishedAt: iso(minAgo),
});
type Steps = NonNullable<Plan["execution"]>["steps"];
const ended = (
  status: "succeeded" | "failed",
  minAgo: number,
  input: Plan["input"] = plan().input,
  steps: Steps = [],
): Plan =>
  plan({
    status,
    input,
    execution: {
      planId: plan().id,
      dryRun: false,
      status,
      steps,
      startedAt: iso(minAgo + 5),
      finishedAt: iso(minAgo),
    },
  });

const calls: { url: string; body: unknown }[] = [];
const show = (
  it: AttentionItem,
  plans: Plan[] = [],
  planned: Response = Response.json(plan()),
  others = 0,
  start?: Response,
  poll: "ok" | "error" = "ok",
  lab: typeof homelab = homelab,
) => {
  calls.length = 0;
  const off = {
    ...proxmox,
    backups: {
      ...proxmox.backups,
      jobs: proxmox.backups?.jobs.map((j) => ({ ...j, enabled: false, vmids: j.vmids.filter((v) => v !== 107) })),
    },
  };
  const status = {
    id: "proxmox",
    name: "Proxmox",
    status: poll,
    pollIntervalSec: 60,
    lastPollAt: iso(1),
    lastError: null,
    reason: null,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        // A run answers late: the page polls the plan meanwhile.
        return url.endsWith("/execute")
          ? start
            ? Promise.resolve(start.clone())
            : new Promise<Response>(() => undefined)
          : Promise.resolve(planned.clone());
      }
      const body: Record<string, unknown> = {
        "/api/homelab": lab,
        "/api/overview": { ...overview, dryRun: false },
        "/api/integrations/proxmox": { status, snapshot: { id: "proxmox", data: off } },
        "/api/actions/plans": { plans },
        [`/api/actions/plans/${plan().id}`]: plans[0] ?? plan(),
      };
      return Promise.resolve(Response.json(body[url] ?? {}, { status: url in body ? 200 : 404 }));
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <AttentionList items={[it, ...Array.from({ length: others }, (_, i) => item(`o${i}`, `other ${i}`))]} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return qc;
};

describe("a row that can be solved on the spot", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks once, with the warnings, and starts only on the button in the question", async () => {
    show(APPS);
    await userEvent.click(await screen.findByRole("button", { name: "Update" }));
    const ask = within(screen.getByRole("dialog", { name: "Update 2 apps?" }));
    expect(ask.getByText(/wiki to 2\.6\.0, paperless to 2\.20\.1\. A snapshot/)).toBeInTheDocument();
    expect(await ask.findByText("wiki has no backup from the last 7 days.")).toBeInTheDocument();
    expect(calls).toEqual([
      { url: "/api/actions/guest.update/plan", body: { input: { vmids: [102, 107], scope: "app" } } },
    ]);
    await userEvent.click(ask.getByRole("button", { name: "Update 2 apps" }));
    expect(calls[1]).toEqual({
      url: `/api/actions/plans/${plan().id}/execute`,
      body: { confirmation: "update 2 containers" },
    });
    expect(await screen.findByText("Updating, 0 of 2 done")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  });

  it("stays in view below more urgent items", async () => {
    show({ ...APPS, severity: "info" }, [], undefined, 7);
    expect(await screen.findByRole("button", { name: "Update" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show 2 more" })).toBeInTheDocument();
  });

  it("starts nothing when it is dismissed", async () => {
    show(APPS);
    await userEvent.click(await screen.findByRole("button", { name: "Update" }));
    await userEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.some((c) => c.url.endsWith("/execute"))).toBe(false);
  });

  it("switches on the job that covers most, with the containers it misses", async () => {
    show(BACKUPS);
    await userEvent.click(await screen.findByRole("button", { name: "Switch on" }));
    expect(screen.getByText(/New in that backup: paperless\./)).toBeInTheDocument();
    expect(calls).toEqual([
      {
        url: "/api/actions/proxmox.backup-job/plan",
        body: { input: { jobId: "backup-nightly", enable: true, addVmids: [107] } },
      },
    ]);
  });

  it("says why it cannot, and where to choose by hand", async () => {
    const message = "wiki has only 80 MB of disk space left";
    show(APPS, [], Response.json({ statusCode: 409, error: "Conflict", message }, { status: 409 }));
    await userEvent.click(await screen.findByRole("button", { name: "Update" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByRole("button", { name: "Update 2 apps" })).toBeNull();
    expect(screen.getByRole("link", { name: "Choose which ones" })).toHaveAttribute("href", "/homelab#updates");
  });

  it("does not offer again what just ran, until it has been checked", async () => {
    show(APPS, [ended("succeeded", 2, undefined, [ok(102, 4), ok(107, 2)])]);
    expect(await screen.findByText(/^Done/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  });

  it("offers only what is left when some of it was updated elsewhere, or before a failure", async () => {
    show(APPS, [ended("failed", 2, undefined, [ok(102, 4)])]);
    await userEvent.click(await screen.findByRole("button", { name: "Update" }));
    expect(screen.getByRole("dialog", { name: "Update paperless?" })).toBeInTheDocument();
    expect(calls[0]?.body).toEqual({ input: { vmids: [107], scope: "app" } });
  });

  it("offers an app again when it was checked after its update", async () => {
    // The demo checked 20 minutes ago.
    show(APPS, [ended("succeeded", 30, undefined, [ok(102, 31), ok(107, 30)])]);
    expect(await screen.findByRole("button", { name: "Update" })).toBeInTheDocument();
  });

  it("keeps a refused start on the row", async () => {
    show(
      APPS,
      [],
      undefined,
      0,
      Response.json({ statusCode: 409, error: "Conflict", message: "State changed" }, { status: 409 }),
    );
    await userEvent.click(await screen.findByRole("button", { name: "Update" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Update 2 apps" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Update 2 apps" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Not started. State changed");
  });

  it("does not call a run that was started and went wrong not started", async () => {
    const plans: Plan[] = [];
    const lost = Response.json({ statusCode: 502, error: "Bad Gateway", message: "no answer" }, { status: 502 });
    const qc = show(APPS, plans, undefined, 0, lost);
    await userEvent.click(await screen.findByRole("button", { name: "Update" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Update 2 apps" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Update 2 apps" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    plans.push(ended("failed", 0));
    await qc.invalidateQueries({ queryKey: ["plans"] });
    expect(await screen.findByRole("link", { name: "See why" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not ask again by itself when it was solved meanwhile and shows up later", async () => {
    const plans: Plan[] = [];
    const qc = show(APPS, plans);
    await userEvent.click(await screen.findByRole("button", { name: "Update" }));
    plans.push(ended("succeeded", 0, undefined, [ok(102, 1), ok(107, 0)]));
    await qc.invalidateQueries({ queryKey: ["plans"] });
    expect(await screen.findByText(/^Done/)).toBeInTheDocument();
    plans.length = 0;
    await qc.invalidateQueries({ queryKey: ["plans"] });
    expect(await screen.findByRole("button", { name: "Update" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("says a job waits for its machine, and gives focus back after Not now", async () => {
    const execution = {
      planId: plan().id,
      dryRun: false,
      status: "running" as const,
      steps: [],
      startedAt: iso(0),
      finishedAt: null,
    };
    const live = [{ stepId: "update-102", state: "starting" as const, since: iso(0), waitsFor: null, log: "" }];
    const plans = [plan({ status: "executing", execution, live })];
    const qc = show(APPS, plans);
    expect(await screen.findByText("Waiting for the machine to pick it up, 0 of 2 done")).toBeInTheDocument();
    plans.length = 0;
    await qc.invalidateQueries({ queryKey: ["plans"] });
    const button = await screen.findByRole("button", { name: "Update" });
    const closed = vi.spyOn(HTMLDialogElement.prototype, "close");
    await userEvent.click(button);
    await userEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(closed).toHaveBeenCalled(); // the browser returns focus on close(), not when the dialog is just removed
  });

  it("calls backups on only until Proxmox was really read again", async () => {
    const on = (minAgo: number) => [
      {
        ...ended("succeeded", minAgo, { jobId: "backup-nightly", enable: true, addVmids: [] }),
        actionId: "proxmox.backup-job",
      },
    ];
    // The poll of a minute ago failed, so the reading is older than its time says.
    show(BACKUPS, on(5), undefined, 0, undefined, "error");
    expect(await screen.findByText(/^Done/)).toBeInTheDocument();
    cleanup();
    show(BACKUPS, on(5));
    expect(await screen.findByRole("button", { name: "Switch on" })).toBeInTheDocument();
  });

  it("is a plain link, with its arrow, when no single action solves it", async () => {
    show(APPS, [], undefined, 0, undefined, "ok", { ...homelab, updates: { guests: [], unchecked: [] } });
    const link = await screen.findByRole("link", { name: /2 apps can be updated/ });
    expect(link.querySelector("svg")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  });

  it("closes the question when the run was started elsewhere", async () => {
    const plans: Plan[] = [];
    const qc = show(APPS, plans);
    await userEvent.click(await screen.findByRole("button", { name: "Update" }));
    const execution = {
      planId: plan().id,
      dryRun: false,
      status: "running" as const,
      steps: [],
      startedAt: iso(0),
      finishedAt: null,
    };
    plans.push(plan({ status: "executing", execution }));
    await qc.invalidateQueries({ queryKey: ["plans"] });
    expect(await screen.findByRole("link", { name: "Progress" })).toBeInTheDocument();
    plans[0] = ended("failed", 0);
    await qc.invalidateQueries({ queryKey: ["plans"] });
    expect(await screen.findByRole("button", { name: "Update" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows a failed try with its reason one tap away, and ignores a run about something else", async () => {
    show(APPS, [ended("failed", 2)]);
    expect(await screen.findByRole("link", { name: "See why" })).toHaveAttribute("href", `/actions?plan=${plan().id}`);
    expect(screen.getByRole("button", { name: "Update" })).toBeInTheDocument();
  });

  it("does not take an update of packages for one of apps", async () => {
    show(APPS, [ended("failed", 2, { vmids: [102], scope: "os" })]);
    expect(await screen.findByRole("button", { name: "Update" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "See why" })).toBeNull();
  });
});
