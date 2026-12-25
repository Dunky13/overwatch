import { describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { ExecutionResult, ExecutorJob, Overview, Plan } from "@overwatch/protocol";
import { executorJobs, integrationSnapshots } from "../src/db/schema.ts";
import { fullEnv, seedMirror } from "./helpers.ts";
import { jsonH, setup } from "./world.ts";

const live = { ...fullEnv, OVERWATCH_DRY_RUN: "false" };
const GB = 1e9;
const lxc = (vmid: number, name: string, disk = 2 * GB, maxdisk = 8 * GB) => ({
  type: "lxc",
  vmid,
  name,
  node: "pve",
  status: "running",
  disk,
  maxdisk,
});

async function world(guests: object[] = [lxc(610, "budget"), lxc(611, "notes")]) {
  let late = 0;
  const now = () => new Date(Date.now() + late);
  const s = await setup({ guests }, live, { executeWaitMs: 5, now });
  const pass = (ms: number) => (late += ms);
  s.setTick(() => {}); // jobs end only when a test says so
  const daemon = (daemonVersion: string) => seedMirror(s.db, s.pveHost.hostId, [], { daemonVersion });
  daemon("0.1.9");
  const plan = async (vmids: number[], scope = "os") =>
    Plan.parse((await s.plan("guest.update", { vmids, scope })).json());
  const get = async (id: string) =>
    Plan.parse((await s.app.inject({ method: "GET", url: `/api/actions/plans/${id}`, headers: jsonH })).json());
  const start = async (p: Plan) =>
    ExecutionResult.parse((await s.execute(p.id, { confirmation: p.confirm })).json()).status;
  const jobs = () => s.db.select().from(executorJobs).orderBy(asc(executorJobs.createdAt)).all();
  const end = (id: string | undefined, status: "succeeded" | "failed") =>
    s.db
      .update(executorJobs)
      .set({ status, finishedAt: new Date(), logTail: "the end" })
      .where(eq(executorJobs.id, id ?? ""))
      .run();
  const until = async (ok: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 200 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 5));
    expect(await ok()).toBe(true);
  };
  // Containers with an open job.
  const vmids = () =>
    jobs()
      .filter((j) => j.status === "queued")
      .map((j) => ExecutorJob.shape.spec.parse(JSON.parse(j.spec)))
      .flatMap((spec) => (spec.kind === "guest.update" ? [spec.vmid] : []));
  const power = (vmid: number) => s.plan("proxmox.power", { vmid, op: "shutdown" });
  return { ...s, rawPlan: s.plan, power, plan, get, start, jobs, end, until, daemon, vmids, pass };
}

describe("a running update", () => {
  it("shows the log of the step it is at, one by one on a daemon that cannot do more", async () => {
    const w = await world();
    w.daemon("0.1.8");
    const p = await w.plan([610, 611]);
    expect(await w.start(p)).toBe("running");
    expect((await w.get(p.id)).live).toMatchObject([
      { stepId: "update-610", state: "starting", log: "" },
      { stepId: "update-611", state: "waiting", waitsFor: null },
    ]);
    const [job] = w.jobs();
    w.db
      .update(executorJobs)
      .set({ status: "running", assignedAt: new Date(), logTail: "Unpacking libc6" })
      .where(eq(executorJobs.id, job?.id ?? ""))
      .run();
    expect((await w.get(p.id)).live?.[0]).toMatchObject({ state: "running", log: "Unpacking libc6" });
    expect(w.jobs()).toHaveLength(1);
    w.end(job?.id, "succeeded");
    await w.until(() => w.jobs().length === 2);
    expect((await w.get(p.id)).execution?.steps.map((s) => s.status)).toEqual(["ok"]);
    w.end(w.jobs()[1]?.id, "succeeded");
    await w.until(async () => (await w.get(p.id)).status === "succeeded");
    expect((await w.get(p.id)).live).toBeUndefined();
  });

  it("updates different containers side by side, four per machine, and one that fails stops no other", async () => {
    const ids = [610, 611, 612, 613, 614];
    const w = await world(ids.map((id) => lxc(id, `c${id}`)));
    const [a, b] = [await w.plan(ids.slice(0, 3)), await w.plan(ids.slice(3))];
    await w.start(a);
    await w.start(b);
    await w.until(() => w.jobs().length === 4);
    expect(w.vmids()).toEqual([610, 611, 612, 613]);
    expect((await w.get(b.id)).live).toMatchObject([
      { stepId: "update-613", state: "starting" },
      { stepId: "update-614", state: "waiting", waitsFor: null },
    ]);
    w.end(w.jobs()[0]?.id, "failed");
    await w.until(() => w.jobs().length === 5);
    expect(w.vmids()).toEqual([611, 612, 613, 614]);
    for (const j of w.jobs().slice(1)) w.end(j.id, "succeeded");
    await w.until(async () => (await w.get(a.id)).status === "failed" && (await w.get(b.id)).status === "succeeded");
    const steps = (await w.get(a.id)).execution?.steps.map((s) => [s.stepId, s.status]);
    expect(steps?.toSorted()).toEqual([
      ["update-610", "failed"],
      ["update-611", "ok"],
      ["update-612", "ok"],
    ]);
  });

  it("holds only the container that another run is still updating", async () => {
    const w = await world();
    const [a, b] = [await w.plan([610], "os"), await w.plan([610, 611], "os")];
    await w.start(a);
    await w.start(b);
    await w.until(() => w.jobs().length === 2);
    expect(w.vmids()).toEqual([610, 611]);
    expect((await w.get(b.id)).live).toMatchObject([
      { stepId: "update-610", state: "waiting", waitsFor: "Update packages of budget" },
      { stepId: "update-611", state: "starting" },
    ]);
    for (const j of w.jobs()) w.end(j.id, "succeeded");
    await w.until(() => w.jobs().length === 3);
    expect(w.vmids()).toEqual([610]);
    w.end(w.jobs()[2]?.id, "succeeded");
    await w.until(async () => (await w.get(b.id)).status === "succeeded");
  });

  it("looks again at the container when its turn comes: the update before it may have filled its disk", async () => {
    const guests = [lxc(610, "budget")];
    const w = await world(guests);
    const [a, b] = [await w.plan([610]), await w.plan([610])];
    await w.start(a);
    await w.start(b);
    guests[0] = lxc(610, "budget", 7.9 * GB);
    w.end(w.jobs()[0]?.id, "succeeded");
    await w.until(async () => (await w.get(b.id)).status === "failed");
    expect((await w.get(b.id)).execution?.steps.at(-1)?.error).toMatch(/budget has only 100 MB of disk space left/);
    expect(w.jobs()).toHaveLength(1);
  });

  it("holds the next update of the same container, says so, and starts it afterwards", async () => {
    const w = await world();
    const [a, b] = [await w.plan([610]), await w.plan([610], "os")];
    await w.start(a);
    expect(await w.start(b)).toBe("running");
    expect(await w.get(b.id)).toMatchObject({
      status: "executing",
      live: [{ state: "waiting", waitsFor: "Update packages of budget" }],
    });
    expect(w.jobs()).toHaveLength(1);
    // Asking twice does not run it twice.
    expect((await w.execute(b.id, { confirmation: b.confirm })).statusCode).toBe(409);
    w.end(w.jobs()[0]?.id, "succeeded");
    await w.until(() => w.jobs().length === 2);
    expect((await w.get(b.id)).live?.[0]?.state).toBe("starting");
    w.end(w.jobs()[1]?.id, "succeeded");
    await w.until(async () => (await w.get(b.id)).status === "succeeded");
  });

  it("does not run the held update when the one before it failed", async () => {
    const w = await world();
    // Also when an earlier update had failed already, so both were planned with that warning.
    const old = await w.plan([610]);
    await w.start(old);
    w.end(w.jobs()[0]?.id, "failed");
    await w.until(async () => (await w.get(old.id)).status === "failed");
    const [a, b] = [await w.plan([610]), await w.plan([610])];
    await w.start(a);
    await w.start(b);
    w.end(w.jobs()[1]?.id, "failed");
    await w.until(async () => (await w.get(b.id)).status === "failed");
    expect(w.jobs()).toHaveLength(2);
    // Looked at and planned anew: allowed.
    const again = await w.plan([610]);
    expect(await w.start(again)).toBe("running");
    w.end(w.jobs()[2]?.id, "succeeded");
    await w.until(async () => (await w.get(again.id)).status === "succeeded");
    expect((await w.get(b.id)).execution?.steps.at(-1)?.error).toMatch(
      /^Not started: an update of this container failed after this one was planned/,
    );
  });

  it("does not run an update that was planned before a failure and confirmed after it", async () => {
    const w = await world();
    const [a, b] = [await w.plan([610]), await w.plan([610])];
    await w.start(a);
    w.end(w.jobs()[0]?.id, "failed");
    await w.until(async () => (await w.get(a.id)).status === "failed");
    await w.start(b);
    await w.until(async () => (await w.get(b.id)).status === "failed");
    expect((await w.get(b.id)).execution?.steps[0]?.error).toMatch(/^Not started: an update of this container failed/);
    expect(w.jobs()).toHaveLength(1);
  });

  it("gives up on a machine that is off after one wait, not one per container", async () => {
    const ids = [610, 611, 612, 613, 614, 615];
    const w = await world(ids.map((id) => lxc(id, `c${id}`)));
    const p = await w.plan(ids);
    await w.start(p);
    await w.until(() => w.jobs().length === 4);
    w.pass(16 * 60_000);
    await w.until(async () => (await w.get(p.id)).status === "failed");
    expect(w.jobs().map((j) => j.status)).toEqual(Array(4).fill("cancelled"));
    const errors = (await w.get(p.id)).execution?.steps.map((s) => s.error);
    expect(errors?.filter((e) => e?.startsWith("Not started: the machine did not pick up"))).toHaveLength(2);
  });

  it("runs once when the button is tapped twice", async () => {
    const w = await world();
    const p = await w.plan([610]);
    const taps = await Promise.all([1, 2].map(() => w.execute(p.id, { confirmation: p.confirm })));
    expect(taps.map((t) => t.statusCode).toSorted()).toEqual([200, 409]);
    expect(w.jobs()).toHaveLength(1);
    w.end(w.jobs()[0]?.id, "succeeded");
    await w.until(async () => (await w.get(p.id)).status === "succeeded");
  });

  it("checks the typed confirmation of an update that has to wait", async () => {
    const w = await world();
    const [a, b] = [await w.plan([610]), await w.plan([610])];
    await w.start(a);
    expect((await w.execute(b.id, { confirmation: "nope" })).statusCode).toBe(422);
    expect((await w.get(b.id)).status).toBe("planned");
    w.end(w.jobs()[0]?.id, "succeeded");
    await w.until(async () => (await w.get(a.id)).status === "succeeded");
  });

  it("keeps every container that is still to be updated from being restarted or shut down", async () => {
    const w = await world([lxc(610, "budget"), lxc(611, "notes"), lxc(612, "other")]);
    const p = await w.plan([610, 611]);
    await w.start(p);
    const power = async () => {
      const codes = [];
      for (const id of [610, 611, 612]) codes.push((await w.power(id)).statusCode);
      return codes;
    };
    expect(await power()).toEqual([409, 409, 200]);
    w.end(w.jobs()[0]?.id, "succeeded");
    await w.until(async () => (await w.get(p.id)).execution?.steps.length === 1);
    expect(await power()).toEqual([200, 409, 200]);
    w.end(w.jobs()[1]?.id, "succeeded");
    await w.until(async () => (await w.get(p.id)).status === "succeeded");
    expect(await power()).toEqual([200, 200, 200]);
  });
});

describe("disk space of a container", () => {
  it("refuses an update without room for it and says how to make room", async () => {
    const w = await world([lxc(610, "budget"), lxc(645, "recipes", 3.95 * GB, 4.1 * GB)]);
    const r = await w.rawPlan("guest.update", { vmids: [610, 645], scope: "os" });
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toMatch(/recipes has only 150 MB.*pct resize 645 rootfs \+2G.*leave it out/);
    expect((await w.plan([610])).warnings.join()).not.toMatch(/full/);
  });

  it("names full containers on Home", async () => {
    const w = await world();
    const guest = (g: ReturnType<typeof lxc>) => ({
      ...g,
      template: false,
      cpu: 0,
      maxcpu: 1,
      mem: 0,
      maxmem: 1,
      netin: 0,
      netout: 0,
      uptime: 1,
      tags: [],
    });
    const guests = [
      lxc(610, "budget"),
      lxc(646, "wiki", 7 * GB),
      lxc(201, "big", 900 * GB, 1000 * GB),
      lxc(202, "small", 2.52 * GB, 3 * GB),
      lxc(203, "tiny", 0.3 * GB, 0.6 * GB),
      lxc(645, "recipes", 3.95 * GB, 4.1 * GB),
    ].map(guest);
    const data = { nodes: [], guests, storage: [], tasks: [], nextId: 100 };
    w.db
      .insert(integrationSnapshots)
      .values({
        id: "proxmox",
        status: "ok",
        lastPollAt: new Date(),
        data: JSON.stringify({ id: "proxmox", data }),
      })
      .run();
    const o = Overview.parse((await w.app.inject({ method: "GET", url: "/api/overview", headers: jsonH })).json());
    expect(o.attention.find((i) => i.id === "guest-disks")).toMatchObject({
      severity: "critical",
      title: "3 containers have little disk space left",
      detail: "recipes: 150 MB free, wiki: 1.0 GB free, small: 480 MB free",
    });
  });
});
