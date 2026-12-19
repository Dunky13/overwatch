import { render, screen } from "@testing-library/react";
import type { AgentConfigView } from "@overwatch/protocol";
import { AgentConfigTable } from "./pages/Hosts.tsx";

const view: AgentConfigView = {
  truncated: false,
  rows: [
    {
      path: "~/.claude/CLAUDE.md",
      sha256: "a".repeat(64),
      size: 2048,
      modifiedAt: "2026-12-18T10:00:00.000Z",
      status: "same",
    },
    {
      path: "~/.codex/shared.md",
      sha256: "b".repeat(64),
      size: 10,
      modifiedAt: "2026-12-01T10:00:00.000Z",
      status: "differs",
      newestHost: "vega",
      newestModifiedAt: "2026-12-18T09:00:00.000Z",
    },
    { path: "~/.agents/u.md", sha256: null, size: 5, modifiedAt: "2026-12-01T10:00:00.000Z", status: "unreadable" },
    {
      path: "~/.agents/x.md",
      sha256: null,
      size: null,
      modifiedAt: null,
      status: "missing",
      newestHost: "vega",
      newestModifiedAt: "2026-12-18T09:00:00.000Z",
    },
  ],
  missingSkills: [{ name: "review", host: "vega" }],
};

describe("agent config table", () => {
  it("shows a short hash and a status per file against the other hosts", () => {
    render(<AgentConfigTable view={view} />);
    const row = (path: string) => screen.getByText(path).closest("tr");
    expect(row("~/.claude/CLAUDE.md")).toHaveTextContent("aaaaaaaa");
    expect(row("~/.claude/CLAUDE.md")).toHaveTextContent("Same as newest");
    expect(row("~/.codex/shared.md")).toHaveTextContent(/Differs from vega \(modified .+\)/);
    expect(row("~/.agents/x.md")).toHaveTextContent("Missing here");
    expect(row("~/.agents/u.md")).toHaveTextContent("Unreadable here");
    expect(screen.getByText(/review \(on vega\)/)).toBeInTheDocument();
  });
});
