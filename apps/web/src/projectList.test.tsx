import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ForgesSnapshot, Overview, ProjectList, QueueList } from "@overwatch/protocol";
import { App } from "./App.tsx";
import { forges as demoForges, overview } from "./demo/fixtures-integrations.ts";
import { projects as demoProjects, queueList } from "./demo/fixtures.ts";
import { mockResponse } from "./demo/mock.ts";
import { needsYou, projectList } from "./projects.ts";
import { ToastProvider } from "./toast.tsx";

const { projects } = ProjectList.parse({ projects: demoProjects, total: demoProjects.length });
const { forges } = ForgesSnapshot.parse(demoForges);
const { attention } = Overview.parse(overview);
const { jobs } = QueueList.parse(queueList);
const all = (over: Partial<Parameters<typeof projectList>[0]> = {}) =>
  projectList({ projects, forges, attention, jobs, ...over });
const named = (list: ReturnType<typeof all>, name: string) => list.find((p) => p.name === name)!;

describe("projectList", () => {
  it("lists a project once, wherever it is checked out, with its CI and its loose ends", () => {
    const list = all();
    expect(list.filter((p) => p.name === "acme-web")).toHaveLength(1);
    const ledger = named(list, "ledger-api");
    expect(ledger.needs.map((n) => n.text)).toEqual([
      "CI fails on main",
      "1 branch never pushed",
      "1 open pull request",
    ]);
    expect(ledger.open).toEqual({
      text: "Open the run",
      href: "https://git.example.com/acme/ledger-api/actions/runs/311",
    });
    expect(list[0]).toBe(ledger);
  });

  it("gives a failed agent job to the project it ran in", () => {
    expect(named(all(), "infra-gitops").needs.map((n) => n.text)).toEqual(["Agent job failed: terraform plan"]);
  });

  it("says one kind of loose end once, however many folders have it", () => {
    const own = attention.find((i) => i.kind === "uncommitted")!;
    const twice = [own, { ...own, id: `${own.id}-2` }];
    expect(named(all({ attention: twice }), "ml-notebooks").needs.map((n) => n.text)).toEqual([
      "Uncommitted work older than 3 days in 2 folders",
    ]);
  });

  it("has no CI to check without a forge", () => {
    const clean = projects.map((p) => ({ ...p, flags: [] }));
    const web = named(all({ projects: clean, forges: null, attention: [] }), "acme-web");
    expect(web).toMatchObject({ sure: true, facts: [] });
  });

  it("mentions changes Home does not list yet, and commits that are only ahead", () => {
    const ahead = projects.map((p) => (p.name === "infra-gitops" ? { ...p, flags: ["unpushed" as const] } : p));
    expect(named(all({ projects: ahead }), "infra-gitops").needs.map((n) => n.text)).toContain("Commits not pushed");
    expect(named(all(), "render-farm").needs.map((n) => n.text)).toContain("Uncommitted changes");
  });

  it("does not ask for you over notes", () => {
    const list = all();
    expect(needsYou(named(list, "dotfiles"))).toBe(false);
    expect(named(list, "dotfiles").needs).not.toEqual([]);
    expect(needsYou(named(list, "ml-notebooks"))).toBe(true);
  });

  it("lists a repository that no machine has, and never calls a project good whose CI was not read", () => {
    const list = all({ projects: projects.filter((p) => p.name !== "ledger-api") });
    expect(named(list, "acme/ledger-api")).toMatchObject({ to: null, open: { text: "Open the run" } });
    expect(named(all({ forges: [] }), "acme-web").sure).toBe(false);
    expect(named(all({ forges: [] }), "acme-web").facts).toContain("CI not checked");
    expect(named(all(), "acme-web").sure).toBe(true);
    // Home not in yet: its CI fails all the same.
    const early = named(all({ attention: undefined }), "ledger-api");
    expect(early).toMatchObject({ sure: false, needs: [{ text: "CI fails on main", tone: "bad" }, {}] });
    const noRun = forges.map((f) => ({
      ...f,
      repos: f.repos.map((r) => ({ ...r, defaultBranchCi: "unknown" as const })),
    }));
    expect(named(all({ forges: noRun }), "acme-web").sure).toBe(false);
  });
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
  Element.prototype.scrollIntoView = vi.fn();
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

describe("the Projects page", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("opens an old alert about CI at the project's row", async () => {
    open("/dev?repo=forge%3Aacme%2Fledger-api");
    const row = (await screen.findByRole("link", { name: "ledger-api" })).closest("li");
    expect(row).toHaveAttribute("aria-current", "true");
    expect(within(row!).getByRole("link", { name: /Open the run/ })).toBeInTheDocument();
  });

  it("shows as many projects under a filter as the filter says", async () => {
    open("/projects?filter=dirty");
    const filter = await screen.findByRole("link", { name: /^Uncommitted \d/ });
    expect(filter).toHaveAttribute("aria-current", "page");
    await screen.findByRole("list", { name: "Needs you" });
    expect(document.querySelectorAll(".ct-row")).toHaveLength(Number(filter.textContent?.match(/\d+/)?.[0]));
  });

  it("opens the fold that holds the repository an old alert is about", async () => {
    const few = projects.filter((p) => p.name === "dotfiles");
    open("/projects?repo=forge%3Aacme%2Finfra-gitops", (url, init) =>
      String(url).includes("/api/projects?")
        ? new Response(JSON.stringify({ projects: few, total: 1, unread: [] }))
        : mockResponse(url, init),
    );
    const list = await screen.findByRole("list", { name: "Only on a forge" });
    const row = within(list)
      .getByRole("link", { name: /acme\/infra-gitops/ })
      .closest("li");
    expect(row).toHaveAttribute("aria-current", "true");
    expect(row?.closest("details")).toHaveAttribute("open");
  });

  it("puts failing CI under Needs you, and guesses at no job, while Home cannot be read", async () => {
    open("/projects", (url, init) =>
      /\/api\/(overview|queue)/.test(String(url)) ? new Response("{}", { status: 500 }) : mockResponse(url, init),
    );
    const needs = await screen.findByRole("list", { name: "Needs you" });
    expect(within(needs).getByText("CI fails on main")).toBeInTheDocument();
    expect(screen.queryByText(/could not be matched/)).toBeNull();
  });

  it("does not say there are no loose ends when a source could not be read", async () => {
    open("/projects", (url, init) =>
      String(url).includes("/api/overview") ? new Response("{}", { status: 500 }) : mockResponse(url, init),
    );
    expect(await screen.findByText(/What Home knows about them could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText("No loose ends found")).toBeNull();
  });
});
