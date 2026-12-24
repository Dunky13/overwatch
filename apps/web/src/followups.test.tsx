import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { ApiFailure, errorMessage } from "./api.ts";
import { buildHeatmap } from "./heatmap.tsx";
import { PairingCard } from "./onboarding.tsx";
import { PlanReview } from "./pages/Actions.tsx";
import { Tile } from "./recent.tsx";
import { ToastProvider } from "./toast.tsx";
import { ExtLink } from "./ui.tsx";
import { remoteWebUrl, safeAppPath, safeHref } from "./url.ts";

describe("safe urls", () => {
  it("allows only http(s) for remote links", () => {
    expect(safeHref("https://git.example/o/r")).toBe("https://git.example/o/r");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,x")).toBeNull();
    expect(safeHref(null)).toBeNull();
    expect(safeHref("not a url")).toBeNull();
  });
  it("maps git remotes to their https web page", () => {
    expect(remoteWebUrl("ssh://forgejo@git.example.net:2222/Projects/overwatch.git")).toBe(
      "https://git.example.net/Projects/overwatch",
    );
    expect(remoteWebUrl("git@github.com:owner/repo.git")).toBe("https://github.com/owner/repo");
    expect(remoteWebUrl("https://user:tok@git.example/o/r.git")).toBe("https://git.example/o/r");
    expect(remoteWebUrl("/srv/git/r.git")).toBeNull();
    expect(remoteWebUrl("file:///srv/git/r.git")).toBeNull();
    expect(remoteWebUrl("ssh://host/")).toBeNull();
    expect(remoteWebUrl("ssh:///srv/git/r.git")).toBeNull();
    expect(remoteWebUrl("git@host:o/r.git?private_token=x#frag")).toBe("https://host/o/r");
    expect(remoteWebUrl("http://forge.lan:3000/o/r.git")).toBe("http://forge.lan:3000/o/r");
  });
  it("allows only same-origin paths for in-app links", () => {
    expect(safeAppPath("/dev")).toBe("/dev");
    expect(safeAppPath("//evil.example")).toBeNull();
    expect(safeAppPath("javascript:x")).toBeNull();
  });
  it("ExtLink degrades to text for unsafe or missing URLs", () => {
    render(
      <>
        <ExtLink href="javascript:alert(1)">bad</ExtLink>
        <ExtLink href="https://ok.example/x">good</ExtLink>
        <ExtLink href={null}>none</ExtLink>
      </>,
    );
    expect(screen.queryByRole("link", { name: "bad" })).toBeNull();
    expect(screen.getByRole("link", { name: "good" })).toHaveAttribute("href", "https://ok.example/x");
    expect(screen.queryByRole("link", { name: "none" })).toBeNull();
  });
});

describe("recent work tiles", () => {
  const base = {
    title: "t",
    subtitle: "s",
    agent: "claude",
    host: "mbp",
    hostId: null,
    at: "2026-12-14T10:00:00.000Z",
  };
  it("differentiates kinds on one host and never links unsafe hrefs", () => {
    render(
      <MemoryRouter>
        {(["thread", "job", "pr", "ci"] as const).map((kind) => (
          <Tile
            key={kind}
            item={{ ...base, kind, title: kind, href: kind === "pr" ? "javascript:alert(1)" : undefined }}
          />
        ))}
      </MemoryRouter>,
    );
    for (const [label] of [["LLM thread"], ["Agent job"], ["Pull request"], ["CI run"]])
      expect(screen.getAllByText(label ?? "").length).toBeGreaterThan(0);
    expect(
      document.querySelectorAll(".thumb.kind-thread, .thumb.kind-job, .thumb.kind-pr, .thumb.kind-ci"),
    ).toHaveLength(4);
    expect(document.querySelector('a[href^="javascript"]')).toBeNull();
  });
});

describe("errors and plan states", () => {
  it("shows message, field issues and code from a typed hub error", () => {
    const e = new ApiFailure(422, "Host not found", [{ path: "input.hostname", message: "unknown" }], "PLAN_REFUSED");
    expect(errorMessage(e)).toBe("Host not found (input.hostname: unknown) [PLAN_REFUSED]");
    expect(errorMessage(new Error("x"))).toBe("x");
  });
  it("treats dry-run-complete as terminal: no confirmation form, new-plan hint", () => {
    const plan = {
      id: "6f1c1e0e-0000-4000-8000-000000000000",
      actionId: "a",
      title: "T",
      createdAt: "2026-12-14T10:00:00.000Z",
      expiresAt: "2026-12-14T10:15:00.000Z",
      input: {},
      confirm: "x",
      reclaim: null,
      warnings: [],
      steps: [
        {
          id: "v",
          description: "Check",
          request: { kind: "verify" as const, url: "https://a.example", attempts: 3, intervalSec: 5 },
        },
      ],
      status: "dry-run-complete" as const,
      execution: null,
    };
    render(<PlanReview plan={plan} dryRun busy={false} error={null} onExecute={() => undefined} />);
    expect(screen.getByText("Practice run, nothing changed", { selector: ".badge" })).toBeInTheDocument();
    expect(screen.getByText(/Practice mode is a setting on the server/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/to confirm/)).toBeNull();
    expect(screen.getByText(/VERIFY/)).toBeInTheDocument();
  });
});

describe("pairing executor flag", () => {
  const p = {
    id: "8d5f0a52-2f4a-4a37-8c1b-0f2f6a1b2c3d",
    code: "111222",
    hostname: "pve1",
    os: "linux",
    osVersion: "13",
    arch: "x86_64",
    model: null,
    sourceIp: "10.0.0.2",
    suggestedRoles: [],
    createdAt: "2026-12-14T10:00:00.000Z",
    expiresAt: "2026-12-14T11:00:00.000Z",
    ageSec: 5,
  };
  afterEach(() => vi.unstubAllGlobals());
  it("offers the executor checkbox only with the pve role and sends it", async () => {
    const fetchMock = vi.fn((_u: string, _i?: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify({ hostId: "h", name: "pve1" }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <ul>
            <PairingCard p={p} />
          </ul>
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByLabelText(/Executor/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "pve" }));
    await user.click(screen.getByLabelText(/Executor/));
    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ roles: ["pve"], executor: true });
  });
});

describe("commit heatmap model", () => {
  it("builds Monday-first weeks, fills gaps and ranks the busiest days", () => {
    const h = buildHeatmap(
      [
        { date: "2026-12-10", count: 1 },
        { date: "2026-12-11", count: 3 },
        { date: "2026-12-14", count: 9 },
        { date: "2026-01-01", count: 50 },
      ],
      14,
      "2026-12-14",
    );
    expect(h.total).toBe(13);
    expect(h.activeDays).toBe(3);
    expect(h.busiest[0]).toEqual({ date: "2026-12-14", count: 9 });
    expect(h.weeks.every((w) => w.length === 7)).toBe(true);
    expect(h.weeks[0]?.[0]?.date).toBe("2026-11-30");
    const cells = h.weeks.flat();
    expect(cells.find((c) => c.date === "2026-12-14")?.level).toBe(4);
    expect(cells.find((c) => c.date === "2026-12-12")?.level).toBe(0);
  });
});
