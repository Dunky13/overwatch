import { fireEvent, render, screen, within } from "@testing-library/react";
import { onTestFinished } from "vitest";
import { MemoryRouter } from "react-router";
import type { AttentionItem } from "@overwatch/protocol";
import { AttentionList, FixWithAgent, headline, rankAttention, together } from "./pages/Overview.tsx";

const item = (id: string, severity: AttentionItem["severity"], title: string): AttentionItem => ({
  id,
  severity,
  kind: "k",
  title,
  detail: `${title} detail`,
  source: { type: "host", id: "h1", href: `/hosts/${id}` },
});

describe("attention list", () => {
  const items = [
    item("a", "info", "Info one"),
    item("b", "critical", "Crit one"),
    item("c", "warn", "Warn one"),
    item("d", "warn", "Warn two"),
  ];
  it("ranks by severity and keeps server order within a severity", () => {
    expect(rankAttention(items).map((i) => i.id)).toEqual(["b", "c", "d", "a"]);
  });
  it("renders severity, source and a link to the source", () => {
    render(
      <MemoryRouter>
        <AttentionList items={items} />
      </MemoryRouter>,
    );
    const rows = within(screen.getByRole("list", { name: /most urgent first/i })).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    expect(within(rows[0]!).getByText("Critical")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("Machine:")).toBeInTheDocument();
    expect(within(rows[0]!).getByRole("link", { name: /Crit one/ })).toHaveAttribute("href", "/hosts/b");
  });
  it("shows the five most urgent and expands to the rest", () => {
    const many = Array.from({ length: 11 }, (_, i) =>
      item(`i${i}`, i === 10 ? "critical" : i > 8 ? "info" : "warn", `Item ${i}`),
    );
    render(
      <MemoryRouter>
        <AttentionList items={many} />
      </MemoryRouter>,
    );
    const list = () => within(screen.getByRole("list", { name: /most urgent first/i })).getAllByRole("listitem");
    expect(list()).toHaveLength(5);
    expect(within(list()[0]!).getByText("Item 10")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show 5 more and 1 note" }));
    expect(list()).toHaveLength(11);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(list()).toHaveLength(5);
  });
  it("sums everything up in one sentence", () => {
    expect(headline(items)).toBe("1 urgent problem, 2 more to look at");
    expect(headline(items.filter((i) => i.severity === "warn"))).toBe("2 things to look at, nothing urgent");
    expect(headline(items.filter((i) => i.severity === "info"))).toBe("All good, with a few notes");
    expect(headline([])).toBe("All good");
  });
  it("shows the loose ends in code as one row per kind", () => {
    const of = (id: string, kind: string, title: string): AttentionItem => ({ ...item(id, "warn", title), kind });
    const rows = together([
      of("a", "uncommitted", "app: uncommitted changes older than 3 days"),
      of("d", "disk-full", "nas: / is 90% full"),
      of("b", "uncommitted", "app (copy x-1f2e): uncommitted changes older than 3 days"),
      of("c", "uncommitted", "site: uncommitted changes older than 3 days"),
      of("j", "agent-job-failed", "Agent job failed: build: web"),
    ]);
    expect(rows.map((r) => r.title)).toEqual([
      "2 projects have uncommitted work older than 3 days",
      "nas: / is 90% full",
      "Agent job failed: build: web",
    ]);
    expect(rows[0]).toMatchObject({ detail: "app, site", source: { href: "/projects?filter=dirty" } });
  });
  it("names the machines behind one row about several of them", () => {
    const silent = (n: string): AttentionItem => ({
      ...item(n, "warn", `${n} stopped reporting`),
      kind: "host-silent",
    });
    expect(together([silent("vega"), silent("lyra")])).toMatchObject([
      { title: "2 machines stopped reporting", detail: "vega, lyra", source: { href: "/hosts" } },
    ]);
  });
  it("shows a calm empty state", () => {
    render(
      <MemoryRouter>
        <AttentionList items={[]} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Nothing needs you right now")).toBeInTheDocument();
  });
});

describe("fix with agent", () => {
  const proj = (id: string, path: string): AttentionItem => ({
    id,
    severity: "warn",
    kind: "uncommitted",
    title: `${id} title`,
    detail: `${id} detail`,
    host: { id: "h1", name: "mbp" },
    path,
    source: { type: "project", id: `h1:${path}`, href: `/projects?host=h1&path=${encodeURIComponent(path)}` },
  });
  const pairing: AttentionItem = {
    id: "pairing:p1",
    severity: "critical",
    kind: "pairing-pending",
    title: "New machine waiting to pair: x",
    detail: "Compare code 123456",
    source: { type: "host", id: "p1", href: "/hosts?pairing=p1" },
  };
  const items = [proj("a", "/code/a"), proj("b", "/code/b"), pairing];
  const command = () => screen.getByRole("region", { name: "Command" }).textContent ?? "";
  const box = (name: RegExp) => screen.getByRole("checkbox", { name });

  it("starts with every item but pairings, and runs on the shared host", () => {
    render(<FixWithAgent items={items} />);
    expect(box(/a title/)).toBeChecked();
    expect(screen.queryByRole("checkbox", { name: /pair/ })).toBeNull();
    expect(command()).toMatch(/^claude -- '.*a title.*b title/s);
    expect(command()).not.toContain("pair");
    expect(screen.getByText(/into bash or zsh on mbp\.$/)).toBeInTheDocument();
  });

  it("starts with nothing picked when the list is long", () => {
    render(<FixWithAgent items={Array.from({ length: 11 }, (_, i) => proj(`p${i}`, `/code/p${i}`))} />);
    expect(screen.getByText("Pick at least one item.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Pick all" }));
    expect(command()).toContain("p10 title");
  });

  it("does not change the picks when live updates make the list long or short", () => {
    const of = (n: number) => Array.from({ length: n }, (_, i) => proj(`p${i}`, `/code/p${i}`));
    const short = render(<FixWithAgent items={of(10)} />);
    short.rerender(<FixWithAgent items={of(11)} />);
    expect(command()).toContain("p0 title");
    short.unmount();
    const long = render(<FixWithAgent items={of(11)} />);
    long.rerender(<FixWithAgent items={of(10)} />);
    expect(screen.getByText("Pick at least one item.")).toBeInTheDocument();
  });

  it("narrows to one item, starts in its folder, and keeps new arrivals unpicked", () => {
    const { rerender } = render(<FixWithAgent items={items} />);
    fireEvent.click(box(/b title/));
    expect(command()).toMatch(/^cd '\/code\/a' && claude -- '.*this item/s);
    expect(screen.getByText(/on mbp; it starts in \/code\/a\./)).toBeInTheDocument();
    rerender(<FixWithAgent items={[...items, proj("c", "/code/c")]} />);
    expect(box(/c title/)).not.toBeChecked();
    expect(command()).not.toContain("c title");
    fireEvent.click(screen.getByRole("button", { name: "Pick all" }));
    expect(command()).toContain("c title");
  });

  it("keeps an edit and its folder through live changes, and says when the picks moved", () => {
    const { rerender } = render(<FixWithAgent items={items} />);
    fireEvent.click(box(/b title/));
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "only a, please" } });
    expect(command()).toBe("cd '/code/a' && claude -- 'only a, please'");
    fireEvent.click(box(/b title/));
    expect(command()).toBe("cd '/code/a' && claude -- 'only a, please'");
    expect(screen.getByText(/^The picks changed/)).toHaveAttribute("role", "status");
    rerender(<FixWithAgent items={[]} />);
    expect(screen.getByText("No items left to fix.")).toBeInTheDocument();
    expect(command()).toBe("cd '/code/a' && claude -- 'only a, please'");
    fireEvent.click(screen.getByRole("button", { name: "Reset prompt" }));
    expect(screen.queryByRole("region", { name: "Command" })).toBeNull();
  });

  it("asks for a pick when none is left", () => {
    render(<FixWithAgent items={items} />);
    fireEvent.click(screen.getByRole("button", { name: "Pick none" }));
    expect(screen.getByText("Pick at least one item.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Command" })).toBeNull();
  });

  it("says when the clipboard is unavailable instead of doing nothing", async () => {
    // Plain-HTTP pages have no navigator.clipboard at all.
    const real = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    onTestFinished(() => {
      if (real) Object.defineProperty(navigator, "clipboard", real);
      else Reflect.deleteProperty(navigator, "clipboard");
    });
    render(<FixWithAgent items={items} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
    expect(await screen.findByText("Copy failed: select the text")).toHaveAttribute("role", "status");
  });
});
