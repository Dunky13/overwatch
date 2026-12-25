import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, type ReactElement } from "react";
import { MemoryRouter } from "react-router";
import type { ProjectView } from "@overwatch/protocol";
import { forges, k3s } from "./demo/fixtures-integrations.ts";
import { hostSummaries, projects } from "./demo/fixtures.ts";
import { findProject, HostLink, useLinkedRow } from "./links.tsx";
import { NotReady } from "./pages/Cluster.tsx";
import { FailingCi } from "./pages/Dev.tsx";
import { ForgesSnapshot, HostList, K3sSnapshot, ProjectList } from "@overwatch/protocol";

const { hosts } = HostList.parse({ hosts: hostSummaries });
const all = ProjectList.parse({ projects, total: projects.length }).projects;

function show(ui: ReactElement, at = "/") {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(["hosts"], { hosts });
  const tree = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[at]}>{ui}</MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(tree());
  return () => rerender(tree());
}

describe("names that open their page", () => {
  it("links a machine by any name it goes by, and leaves an unknown one as text", () => {
    show(
      <>
        <HostLink name="Atlas.lan">Atlas.lan</HostLink>
        <HostLink name="nowhere">nowhere</HostLink>
      </>,
    );
    expect(screen.getByRole("link", { name: "Atlas.lan" })).toHaveAttribute("href", "/hosts/atlas");
    expect(screen.getByText("nowhere").closest("a")).toBeNull();
  });

  it("finds a project by folder or name, and never guesses between two", () => {
    const one = all.find((p) => p.hostId === "atlas" && p.path.endsWith("/acme-web"));
    if (!one) throw new Error("no acme-web");
    expect(findProject(all, "atlas", `${one.path}/packages/ui`)).toBe(one);
    expect(findProject(all, "atlas", `${one.path}-old`)).toBeNull();
    expect(findProject(all, "atlas", "acme-web")).toBe(one);
    expect(findProject(all, "atlas", null)).toBeNull();
    // The same folder on two machines, without saying which: only when it is the same remote.
    const twin = { ...one, hostId: "borealis" };
    const url = "git@example.net:someone/acme-web.git";
    expect(findProject([one, twin], null, one.path)).toBe(one);
    const stranger = { ...twin, git: one.git && { ...one.git, remotes: [{ name: "origin", url }] } };
    expect(findProject([one, stranger], null, one.path)).toBeNull();
    const other = (p: Partial<ProjectView>): ProjectView[] => [one, { ...one, path: "/elsewhere/acme-web", ...p }];
    // The same remote is the same project; another remote is another one.
    expect(findProject(other({ hostId: "borealis" }), null, "acme-web")).toBe(one);
    const remotes = [{ name: "origin", url: "git@example.net:someone/acme-web.git" }];
    expect(one.git).not.toBeNull();
    expect(findProject(other({ git: one.git && { ...one.git, remotes } }), "atlas", "acme-web")).toBeNull();
  });
});

describe("a link opens at the problem", () => {
  const scroll = vi.fn();
  beforeEach(() => {
    scroll.mockClear();
    Element.prototype.scrollIntoView = scroll;
  });

  it("marks the row and scrolls to it once, after the shell put the new page at its top", async () => {
    const top = vi.fn();
    function Rows() {
      useLayoutEffect(top, []);
      const linked = useLinkedRow("row");
      return (
        <ul>
          <li {...linked("a")}>a</li>
          <li {...linked("b")}>b</li>
        </ul>
      );
    }
    const again = show(<Rows />, "/?row=b");
    again();
    expect(screen.getByText("b")).toHaveAttribute("aria-current", "true");
    expect(screen.getByText("a")).not.toHaveAttribute("aria-current");
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
    expect(top.mock.invocationCallOrder[0]).toBeLessThan(scroll.mock.invocationCallOrder[0] ?? 0);
  });

  it("names the failed run of a repository and opens it", () => {
    show(<FailingCi forges={ForgesSnapshot.parse(forges).forges} linked={() => ({})} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByRole("listitem")).toHaveTextContent(/acme\/ledger-api, main/);
    expect(screen.getByRole("link", { name: "Open the run" })).toHaveAttribute(
      "href",
      "https://git.example.com/acme/ledger-api/actions/runs/311",
    );
  });

  it("shows why a pod is not ready, and says so when the one asked for is fine again", () => {
    const k = K3sSnapshot.parse(k3s);
    const [bad] = k.notReadyPods;
    show(<NotReady k={k} />, `/cluster?pod=${encodeURIComponent(`${bad?.namespace}/${bad?.name}`)}`);
    expect(screen.getByRole("listitem")).toHaveTextContent("CrashLoopBackOff");
    expect(screen.getByRole("listitem")).toHaveAttribute("aria-current", "true");
    expect(screen.queryByRole("note")).toBeNull();
    show(<NotReady k={{ ...k, notReadyPods: [] }} />, "/cluster?pod=apps/web-1");
    expect(screen.getByRole("note")).toHaveTextContent("web-1 is ready again, or a new pod took its place.");
  });
});
