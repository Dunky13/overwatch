import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { BackupsSection } from "./pages/Backups.tsx";

const now = new Date("2026-12-17T12:00:00Z");
const day = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();
const guest = (vmid: number, name: string) => ({
  vmid,
  type: "lxc" as const,
  name,
  node: "proxmox",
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
  uptime: 0,
  tags: [],
});
const base = { nodes: [], storage: [], tasks: [], nextId: null };
const row = (vmid: number, lastOkAt: string | null, ok = true) => ({
  vmid,
  lastOkAt,
  lastOkStorage: lastOkAt ? "hexos" : null,
  lastAttempt: lastOkAt ? { at: lastOkAt, ok } : null,
  job: "disabled" as const,
  known: true,
});
const empty = { historySince: null, lastRuns: [], errors: [] };

const renderAt = (hash: string, p: Parameters<typeof BackupsSection>[0]["p"]) =>
  render(
    <MemoryRouter initialEntries={[`/homelab${hash}`]}>
      <BackupsSection p={p} now={now} />
    </MemoryRouter>,
  );

describe("backups", () => {
  it("shows disabled jobs and each guest's state, worst first, and scrolls to itself from #backups", () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    onTestFinished(() => {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    });
    renderAt("#backups", {
      ...base,
      guests: [guest(100, "grafana"), guest(101, "immich")],
      backups: {
        jobs: [
          { id: "backup-1", enabled: false, schedule: "03:00", storage: "hexos", nextRunAt: day(-1), vmids: [100] },
        ],
        guests: [row(100, day(1)), row(101, day(49), false)],
        historySince: day(99),
        lastRuns: [],
        errors: ["backup tasks on pvedell: timeout"],
      },
    });
    const rows = screen.getAllByRole("row").filter((r) => within(r).queryByText(/^LXC/));
    expect(rows.map((r) => within(r).getByRole("rowheader").firstChild?.textContent)).toEqual(["immich", "grafana"]);
    expect(within(rows[0] ?? document.body).getByText("failed")).toBeInTheDocument();
    expect(within(rows[0] ?? document.body).getByText("to hexos")).toBeInTheDocument();
    expect(screen.getAllByText("disabled").length).toBeGreaterThan(1);
    expect(screen.getByRole("table", { name: "Backup jobs" })).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("Incomplete: backup tasks on pvedell: timeout.");
    expect(scroll).toHaveBeenCalled();
  });

  it("limits the guest list until asked for more", () => {
    renderAt("", {
      ...base,
      guests: [],
      backups: {
        jobs: [],
        guests: Array.from({ length: 12 }, (_, i) => row(200 + i, null)),
        ...empty,
      },
    });
    expect(screen.getByText("No backup jobs")).toBeInTheDocument();
    expect(screen.getAllByText("none in history")).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(screen.getAllByText("none in history")).toHaveLength(12);
  });

  it("shows a guest whose history could not be read as unknown, not unbacked", () => {
    renderAt("", {
      ...base,
      guests: [guest(300, "napper")],
      backups: { jobs: [], guests: [{ ...row(300, null), known: false, job: "unknown" }], ...empty },
    });
    expect(screen.getAllByText("unknown")).toHaveLength(2);
    expect(screen.queryByText("none in history")).toBeNull();
  });

  it("still shows a backup it found when the rest of the history is incomplete", () => {
    renderAt("", {
      ...base,
      guests: [guest(301, "grafana")],
      backups: { jobs: [], guests: [{ ...row(301, day(2)), known: false }], ...empty },
    });
    expect(screen.getByText("history incomplete")).toBeInTheDocument();
    expect(screen.getByText("to hexos")).toBeInTheDocument();
  });

  it("tells a failed read from a snapshot taken before backups were collected", () => {
    const { unmount } = renderAt("", { ...base, guests: [], backupsError: "HTTP 403" });
    expect(screen.getByText("Backup status unavailable")).toBeInTheDocument();
    expect(screen.getByText("HTTP 403")).toBeInTheDocument();
    unmount();
    renderAt("", { ...base, guests: [] });
    expect(screen.getByText("Waiting for the next Proxmox poll")).toBeInTheDocument();
  });
});
