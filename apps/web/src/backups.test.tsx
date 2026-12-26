import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { coverAll } from "./backups.ts";
import { BackupsSection } from "./pages/Backups.tsx";

const now = new Date();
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
  lastOkStorage: lastOkAt ? "backup-nas" : null,
  lastAttempt: lastOkAt ? { at: lastOkAt, ok } : null,
  job: "disabled" as const,
  known: true,
});
const empty = { historySince: null, lastRuns: [], errors: [] };

const show = (p: Parameters<typeof BackupsSection>[0]["p"]) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <BackupsSection p={p} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe("backups", () => {
  it("shows disabled jobs and each guest's state, worst first", () => {
    show({
      ...base,
      guests: [guest(100, "grafana"), guest(101, "immich")],
      backups: {
        jobs: [
          {
            id: "backup-1",
            enabled: false,
            schedule: "03:00",
            storage: "backup-nas",
            nextRunAt: day(-1),
            vmids: [100],
            ownPick: false,
            node: null,
          },
        ],
        guests: [row(100, day(1)), row(101, day(49), false)],
        historySince: day(99),
        lastRuns: [],
        errors: ["backup tasks on pve2: timeout"],
      },
    });
    const rows = within(screen.getByRole("list", { name: "Containers with backup trouble" })).getAllByRole("listitem");
    expect(rows.map((r) => within(r).getAllByRole("link")[0]?.textContent)).toEqual(["immich", "grafana"]);
    expect(rows[0]).toHaveTextContent(/The backup .* failed\. .* to backup-nas, its scheduled job is switched off/);
    expect(screen.getByRole("button", { name: "Switch on backup-1" })).toBeInTheDocument();
    // Every job is off: said once above the rows, and only the failed attempt keeps a button of its own.
    expect(screen.getByText("Nothing is backed up now.")).toBeInTheDocument();
    expect(within(rows[0] ?? document.body).getByRole("button")).toHaveTextContent("Back up now");
    expect(within(rows[1] ?? document.body).queryByRole("button")).toBeNull();
    expect(screen.getAllByRole("note")[0]).toHaveTextContent("Incomplete: backup tasks on pve2: timeout.");
  });

  it("shows a guest whose history could not be read as unknown, not unbacked", () => {
    show({
      ...base,
      guests: [guest(300, "acorn")],
      backups: { jobs: [], guests: [{ ...row(300, null), known: false, job: "unknown" }], ...empty },
    });
    expect(
      screen.getByText(/Part of the backup history could not be read, scheduled job not known/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Never backed up/)).toBeNull();
    expect(screen.queryByText("Every container has a recent backup")).toBeNull();
  });

  it("backs up everything with one button: the biggest job on, and the containers without a job in it, never a VM", async () => {
    const nas = { ...guest(301, "nas"), type: "qemu" as const };
    const none = (vmid: number) => ({ ...row(vmid, null), job: "none" as const });
    const job = (id: string, enabled: boolean, vmids: number[]) => ({
      id,
      enabled,
      schedule: "03:00",
      storage: id,
      nextRunAt: null,
      vmids,
      ownPick: false,
      node: null,
    });
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
      if (typeof init?.body === "string") sent.push(JSON.parse(init.body));
      return Promise.resolve(new Response("{}", { status: 500 }));
    });
    const snap = (enabled: boolean, loose: boolean): Parameters<typeof show>[0] => ({
      ...base,
      guests: loose ? [guest(300, "acorn"), nas] : [nas],
      backups: {
        ...empty,
        jobs: [job("small", enabled, [1]), job("big", enabled, [1, 2])],
        guests: loose ? [none(300), none(301)] : [],
      },
    });
    const { unmount } = show(snap(false, true));
    expect(screen.getByText("Nothing is backed up now.")).toBeInTheDocument();
    expect(screen.getByText(/back up 3 containers and VMs every day at 03:00, to big/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back up all containers" }));
    expect(sent).toEqual([{ input: { jobId: "big", enable: true, addVmids: [300] } }]);
    unmount();
    show(snap(true, false));
    expect(screen.queryByRole("button", { name: "Back up all containers" })).toBeNull();
    vi.unstubAllGlobals();
  });

  it("builds on a job that runs, skips jobs that cannot take the containers, and names the VMs it leaves out", () => {
    const on = (vmid: number, node = "pve") => ({ ...guest(vmid, `g${vmid}`), node, type: "lxc" as const });
    const vm = { ...guest(9, "nas"), type: "qemu" as const };
    const job = (id: string, enabled: boolean, vmids: number[], over: object = {}) => ({
      id,
      enabled,
      schedule: null,
      storage: id,
      nextRunAt: null,
      vmids,
      ownPick: false,
      node: null,
      ...over,
    });
    const old = job("old-nas", false, [1, 2, 3]);
    expect(coverAll([old, job("now", true, [1])], [on(1), on(2), vm])).toMatchObject({
      job: { id: "now" },
      add: [2],
      vmsLeft: ["nas"],
    });
    // "all" and a job for one node cannot take these: the next one can.
    const all = job("all", true, [1], { ownPick: true });
    const bound = job("bound", true, [1], { node: "pve" });
    expect(coverAll([all, bound, job("list", true, [])], [on(1), on(2, "dell")])?.job.id).toBe("list");
    expect(coverAll([all, bound], [on(1), on(2, "dell")])).toBeNull();
    expect(coverAll([job("now", true, [1, 2])], [on(1), on(2)])).toBeNull();
    // Containers that only another switched-off job covers come along.
    expect(coverAll([old, job("small", false, [4])], [on(1), on(4)])).toMatchObject({
      job: { id: "old-nas" },
      add: [4],
    });
  });

  it("still shows a backup it found when the rest of the history is incomplete", () => {
    show({
      ...base,
      guests: [guest(301, "grafana")],
      backups: { jobs: [], guests: [{ ...row(301, day(2)), known: false }], ...empty },
    });
    expect(screen.getByText(/^Last backup .* to backup-nas, .*\. The history is incomplete$/)).toBeInTheDocument();
  });

  it("tells a failed read from a snapshot taken before backups were collected", () => {
    const { unmount } = show({ ...base, guests: [], backupsError: "HTTP 403" });
    expect(screen.getByText("Backup status unavailable")).toBeInTheDocument();
    expect(screen.getByText("HTTP 403")).toBeInTheDocument();
    unmount();
    show({ ...base, guests: [] });
    expect(screen.getByText("Waiting for the next Proxmox poll")).toBeInTheDocument();
  });
});
