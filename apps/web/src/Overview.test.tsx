import { fireEvent, render, screen, within } from "@testing-library/react";
import { onTestFinished } from "vitest";
import { MemoryRouter } from "react-router";
import type { AttentionItem } from "@overwatch/protocol";
import { AttentionList, FixWithAgent, rankAttention } from "./pages/Overview.tsx";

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
    expect(within(rows[0]!).getByText("Host")).toBeInTheDocument();
    expect(within(rows[0]!).getByRole("link", { name: /Crit one/ })).toHaveAttribute("href", "/hosts/b");
  });
  it("shows the eight most urgent and expands to the rest", () => {
    const many = Array.from({ length: 11 }, (_, i) => item(`i${i}`, i === 10 ? "critical" : "info", `Item ${i}`));
    render(
      <MemoryRouter>
        <AttentionList items={many} />
      </MemoryRouter>,
    );
    const list = () => within(screen.getByRole("list", { name: /most urgent first/i })).getAllByRole("listitem");
    expect(list()).toHaveLength(8);
    expect(within(list()[0]!).getByText("Item 10")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show 3 more" }));
    expect(list()).toHaveLength(11);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(list()).toHaveLength(8);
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
    title: "New host waiting to pair: x",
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
