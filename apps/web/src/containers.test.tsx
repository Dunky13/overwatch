import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import type { z } from "zod";
import type { AttentionItem, HomelabView, ProxmoxSnapshot } from "@overwatch/protocol";
import { containers, filterCounts, toneOf } from "./containers.ts";
import { GuestList } from "./pages/HomelabGuests.tsx";

const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
type Guest = z.infer<typeof ProxmoxSnapshot>["guests"][number];
const guest = (vmid: number, over: Partial<Guest> = {}): Guest => ({
  vmid,
  type: "lxc",
  name: `ct${vmid}`,
  node: "pve",
  status: "running",
  template: false,
  cpu: 0,
  maxcpu: 1,
  mem: 0,
  maxmem: 1,
  disk: 96e9,
  maxdisk: 100e9,
  netin: 0,
  netout: 0,
  uptime: 0,
  tags: [],
  ...over,
});
type Backup = NonNullable<z.infer<typeof ProxmoxSnapshot>["backups"]>["guests"][number];
const backup = (vmid: number, over: Partial<Backup> = {}): Backup => ({
  vmid,
  lastOkAt: day(1),
  lastOkStorage: "nas",
  lastAttempt: { at: day(1), ok: true },
  job: "enabled",
  known: true,
  ...over,
});
const job = (id: string, enabled: boolean, vmids: number[], ownPick = false) => ({
  id,
  enabled,
  schedule: "03:00",
  storage: id,
  nextRunAt: null,
  vmids,
  ownPick,
  node: null,
});
const update = (vmid: number, over: object = {}) => ({
  vmid,
  node: "pve",
  name: `ct${vmid}`,
  checkedAt: day(0),
  os: { id: "debian", pending: 0, security: 0, listsAt: day(0), rebootRequired: false },
  app: { slug: "wiki", version: "1", repo: null },
  error: null,
  latest: { version: "2", url: "https://example.net" },
  appUpdate: false,
  ...over,
});
const snap = (
  guests: ReturnType<typeof guest>[],
  backups: ReturnType<typeof backup>[],
  jobs = [job("nightly", true, [])],
) => ({
  nodes: [],
  guests,
  storage: [],
  tasks: [],
  nextId: null,
  backups: { jobs, guests: backups, historySince: null, lastRuns: [], errors: [] },
});
const lab = (guests: ReturnType<typeof update>[], over: Partial<HomelabView> = {}): HomelabView => ({
  lanes: [],
  updates: { guests, unchecked: [] },
  findings: [],
  securityUnchecked: [],
  devices: [],
  suggestions: [],
  alignment: { guests: [], leftovers: [], notChecked: [], unapplied: [], following: true },
  ...over,
});
const says = (c: ReturnType<typeof containers>[number] | undefined) => c?.needs.map((n) => [n.tone, n.fix?.verb]);

describe("what a container needs", () => {
  it("puts the worst first, and packages that are no security update are only a fact", () => {
    const os = (pending: number, security: number) => ({
      os: { id: "debian", pending, security, listsAt: day(0), rebootRequired: false },
    });
    const list = containers({
      p: snap(
        [guest(1), guest(2), guest(3), guest(4)],
        [backup(1), backup(2), backup(3), backup(4, { lastAttempt: { at: day(0), ok: false } })],
      ),
      lab: lab([update(1, os(3, 0)), update(2, { appUpdate: true }), update(3, os(3, 1)), update(4)]),
      attention: [],
    });
    expect(list.map((c) => c.g.vmid)).toEqual([3, 4, 2, 1]);
    expect(list.map(says)).toEqual([
      [["warn", "Update packages"]],
      [["warn", "Back up now"]],
      [["info", "Update app"]],
      [],
    ]);
    expect(list[3]?.facts.join()).toContain("3 packages waiting");
  });

  it("offers a job only when it runs and can take the container, and never guesses between two", () => {
    // A VM: containers are added all at once, by the banner.
    const verb = (over: Partial<Backup>, jobs: ReturnType<typeof job>[]) =>
      says(
        containers({
          p: snap([guest(1, { type: "qemu" }), guest(2)], [backup(1, over), backup(2)], jobs),
          lab: lab([]),
          attention: [],
        })[0],
      );
    const none: Partial<Backup> = { job: "none" };
    expect(verb(none, [job("a", true, [2])])).toEqual([["warn", "Add to backups"]]);
    expect(verb(none, [job("a", true, [2]), job("b", true, [])])).toEqual([["warn", undefined]]);
    expect(verb(none, [job("a", true, [2], true)])).toEqual([["warn", undefined]]);
    expect(verb({ job: "disabled" }, [job("a", true, [2]), job("b", false, [1])])).toEqual([
      ["warn", "Switch its job on"],
    ]);
  });

  it("says once what goes for all of them", () => {
    const p = snap(
      [guest(1), guest(2)],
      [backup(1, { job: "disabled" }), backup(2, { job: "disabled" })],
      [job("a", false, [1, 2])],
    );
    const s = { p, lab: lab([update(1), update(2)]), attention: [] };
    const list = containers(s);
    expect(list.map(says)).toEqual([[], []]);
    // Not on every row, and never fine either.
    expect(list.map((c) => [toneOf(c), c.facts.join()])).toEqual(
      [1, 2].map(() => ["muted", expect.stringContaining("its scheduled job is switched off")]),
    );
    expect(filterCounts(s)).toEqual({ all: 2, needs: 0, updates: 0, backups: 2, alignment: 0 });
    // The banner adds both to the job, so the rows have no button for it.
    const loose = {
      ...s,
      p: snap([guest(1), guest(2)], [backup(1, { job: "none" }), backup(2)], [job("a", true, [2])]),
    };
    expect(containers(loose).map(says)).toEqual([[["warn", undefined]], []]);
  });

  it("does not call a recent backup trouble because the rest of its history is unread", () => {
    const partly = { known: false };
    const p = snap(
      [guest(1), guest(2)],
      [backup(1, partly), backup(2, { ...partly, lastOkAt: null, lastAttempt: null })],
    );
    expect(filterCounts({ p, lab: lab([]), attention: [] }).backups).toBe(1);
    expect(containers({ p, lab: lab([update(1), update(2)]), attention: [] }).map(toneOf)).toEqual(["muted", "muted"]);
  });

  it("retries a failed backup, also when the banner adds the container to a job", () => {
    const failed = backup(1, { job: "none", lastAttempt: { at: day(0), ok: false } });
    const p = snap([guest(1), guest(2)], [failed, backup(2)], [job("a", true, [2])]);
    expect(says(containers({ p, lab: lab([]), attention: [] })[0])).toEqual([["warn", "Back up now"]]);
    const lost = { ...failed, lastOkAt: null, lastOkStorage: null };
    const q = snap([guest(1), guest(2)], [lost, backup(2)], [job("a", true, [2])]);
    expect(says(containers({ p: q, lab: lab([]), attention: [] })[0])).toEqual([["warn", undefined]]);
  });

  it("counts nothing while a source is missing", () => {
    const p = snap([guest(1)], [backup(1, { lastAttempt: { at: day(0), ok: false } })]);
    expect(filterCounts({ p, attention: [] })).toMatchObject({ all: 1, needs: undefined, updates: undefined });
    expect(filterCounts({ p, lab: lab([]), attention: undefined }).needs).toBeUndefined();
  });

  it("offers no button the hub refuses, and none that deletes or restarts", () => {
    const security = { os: { id: "debian", pending: 1, security: 1, listsAt: day(0), rebootRequired: false } };
    const never = backup(1, { lastOkAt: null, lastOkStorage: null, lastAttempt: null, job: "none" });
    const fix = (kind: "rename-reservation" | "delete-reservation", effect: "none" | "delete") => ({
      title: kind,
      detail: "",
      fix: { kind, uuid: "u" },
      effect,
    });
    const one = (g: ReturnType<typeof guest>, b: Backup, l: HomelabView) =>
      containers({ p: snap([g, guest(2)], [b, backup(2)], []), lab: l, attention: [] })[0]?.needs.map((n) => n.fix);
    // Full, so its update would fail; and nobody knows where a first backup should go.
    expect(one(guest(1, { disk: 99.9e9 }), backup(1), lab([update(1, security)]))).toEqual([null]);
    expect(
      containers({
        p: snap([guest(1), guest(2)], [never, backup(2)], [job("a", true, [2]), job("b", true, [])]),
        lab: lab([update(1), update(2)]),
        attention: [],
      })[0]?.needs.map((n) => n.fix),
    ).toEqual([null]);
    const aligned = (problems: ReturnType<typeof fix>[]) =>
      lab([update(1)], {
        alignment: {
          guests: [{ vmid: 1, name: "ct1", node: "pve", status: "running", mac: null, ip: null, routes: [], problems }],
          leftovers: [],
          notChecked: [],
          unapplied: [],
          following: true,
        },
      });
    const both = one(
      guest(1),
      backup(1),
      aligned([fix("rename-reservation", "none"), fix("delete-reservation", "delete")]),
    );
    expect(both).toEqual([
      {
        verb: "Rename the reservation",
        actionId: "homelab.align",
        input: { fixes: [{ kind: "rename-reservation", uuid: "u" }] },
      },
    ]);
    expect(one(guest(1), backup(1), aligned([fix("delete-reservation", "delete")]))).toEqual([null]);
  });

  it("repeats what Home knows: it ran yesterday, or its disk is full", () => {
    const item = (over: Partial<AttentionItem>): AttentionItem => ({
      id: "x",
      severity: "warn",
      kind: "x",
      title: "",
      detail: "",
      source: { type: "guest", id: "1", href: "/" },
      ...over,
    });
    const list = containers({
      p: snap([guest(1), guest(2, { status: "stopped" })], [backup(1), backup(2)]),
      lab: lab([update(1)]),
      attention: [
        item({ id: "guest-stopped:2" }),
        item({
          id: "guest-disks",
          parts: [{ id: "guest-disk:1", severity: "critical", title: "", detail: "1 GB free" }],
        }),
      ],
    });
    expect(list.map(says)).toEqual([[["bad", undefined]], [["warn", "Start"]]]);
    expect(list[0]?.needs[0]?.text).toBe("Its disk is 96% full, 1 GB free");
    // Its machine is off: nobody knows whether it stopped.
    const [lost] = containers({
      p: snap([guest(2, { status: "unknown" })], [backup(2)]),
      lab: lab([]),
      attention: [item({ id: "guest-stopped:2" })],
    });
    expect(lost?.needs.map((n) => n.text)).toEqual(["Its state is not known. Is pve online?"]);
  });
});

describe("the list", () => {
  const show = (updates: ReturnType<typeof update>[], complete = true) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <GuestList
            list={containers({
              p: snap([guest(1), guest(2)], [backup(1), backup(2, { lastAttempt: { at: day(0), ok: false } })]),
              lab: lab(updates),
              attention: [],
            })}
            opn={null}
            lab={undefined}
            complete={complete}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

  it("shows each container once, under what needs you or under fine", async () => {
    show([update(1), update(2)]);
    const names = (list: string) =>
      within(screen.getByRole("list", { name: list }))
        .getAllByRole("listitem")
        .map((li) => within(li).getAllByRole("link")[0]?.textContent);
    expect(names("Needs you")).toEqual(["ct2"]);
    expect(names("Fine")).toEqual(["ct1"]);
    await userEvent.type(screen.getByRole("searchbox"), "ct1");
    expect(screen.queryByRole("list", { name: "Needs you" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("1 of 2");
  });

  it("calls nothing fine that was not checked", () => {
    show([update(2)]);
    expect(screen.getByRole("list", { name: /not everything is checked/ })).toHaveTextContent("updates not checked");
    expect(screen.queryByRole("list", { name: "Fine" })).toBeNull();
    cleanup();
    show([update(1), update(2)], false);
    expect(screen.queryByRole("list", { name: "Fine" })).toBeNull();
  });
});
