import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { z } from "zod";
import type { Plan } from "@overwatch/protocol";
import { PlanReview } from "./pages/Actions.tsx";

const plan = (over: Partial<z.infer<typeof Plan>> = {}): z.infer<typeof Plan> => ({
  id: "6f1c1e0e-0000-4000-8000-000000000000",
  actionId: "proxmox.power",
  title: "Shutdown CT 650",
  createdAt: "2026-12-14T10:00:00.000Z",
  expiresAt: "2026-12-14T10:15:00.000Z",
  input: { vmid: 650, op: "shutdown" },
  confirm: "plex",
  reclaim: null,
  warnings: ["Guest is running"],
  steps: [
    {
      id: "power",
      description: "POST shutdown",
      request: {
        kind: "http",
        target: "proxmox",
        method: "POST",
        path: "/nodes/pve/lxc/650/status/shutdown",
        query: {},
        contentType: "json",
      },
    },
  ],
  status: "planned",
  execution: null,
  ...over,
});

describe("plan review", () => {
  it("shows every step with its exact request, warnings and the dry-run banner", () => {
    render(<PlanReview plan={plan()} dryRun busy={false} error={null} onExecute={() => undefined} />);
    expect(screen.getByText(/Nothing is sent/)).toBeInTheDocument();
    expect(screen.getByText("Guest is running")).toBeInTheDocument();
    expect(screen.getByText("POST shutdown")).toBeInTheDocument();
    expect(screen.getAllByText(/\/nodes\/pve\/lxc\/650\/status\/shutdown/).length).toBeGreaterThan(0);
  });
  it("takes one button for an update and for a backup job, and typing for anything that reclaims", async () => {
    const onExecute = vi.fn();
    const step = (vmid: number) => ({
      id: `update-${vmid}`,
      description: `Snapshot ${vmid}`,
      request: {
        kind: "executor" as const,
        hostId: "h",
        spec: { kind: "guest.update" as const, vmid, scope: "app" as const },
      },
    });
    const show = (p: Partial<z.infer<typeof Plan>>) =>
      render(<PlanReview plan={plan(p)} dryRun={false} busy={false} error={null} onExecute={onExecute} />);
    const update = { actionId: "guest.update", confirm: "update 2 containers", steps: [step(102), step(107)] };
    const first = show(update);
    expect(screen.queryByLabelText(/to confirm/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Update 2 containers" }));
    expect(onExecute).toHaveBeenCalledWith("update 2 containers", undefined);
    first.unmount();
    const [power] = plan().steps;
    const second = show({ actionId: "proxmox.backup-job", steps: power ? [{ ...power, id: "change" }] : [] });
    expect(screen.getByRole("button", { name: "Change the backup" })).toBeEnabled();
    second.unmount();
    const reclaim = { ctid: 650, ip: "192.0.2.5", oldHostname: "old", confirm: "reclaim 650 old", records: [] };
    show({ ...update, reclaim });
    expect(screen.getByRole("button", { name: "Execute" })).toBeDisabled();
  });
  it("aligns with one button, unless something is deleted", () => {
    const show = (confirm: string) =>
      render(
        <PlanReview
          plan={plan({ actionId: "homelab.align", confirm })}
          dryRun={false}
          busy={false}
          error={null}
          onExecute={() => undefined}
        />,
      );
    const first = show("align");
    expect(screen.getByRole("button", { name: "Align" })).toBeEnabled();
    first.unmount();
    show("delete 1");
    expect(screen.getByRole("button", { name: "Execute" })).toBeDisabled();
  });
  it("keeps Execute disabled until the typed confirmation matches exactly", async () => {
    const onExecute = vi.fn();
    const user = userEvent.setup();
    render(<PlanReview plan={plan()} dryRun busy={false} error={null} onExecute={onExecute} />);
    const button = screen.getByRole("button", { name: /Execute/ });
    const input = screen.getByLabelText(/to confirm/);
    expect(button).toBeDisabled();
    await user.type(input, "ple");
    expect(button).toBeDisabled();
    await user.type(input, "xx");
    expect(button).toBeDisabled();
    await user.clear(input);
    await user.type(input, "plex");
    expect(button).toBeEnabled();
    await user.click(button);
    expect(onExecute).toHaveBeenCalledWith("plex", undefined);
  });
  it.each([
    ["reboot", "Restart plex"],
    ["start", "Start plex"],
  ])("needs one button and no typing for a %s", async (op, label) => {
    const onExecute = vi.fn();
    const steps = plan().steps.map((s) => ({ ...s, id: op }));
    render(<PlanReview plan={plan({ steps })} dryRun={false} busy={false} error={null} onExecute={onExecute} />);
    expect(screen.queryByLabelText(/to confirm/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: label }));
    expect(onExecute).toHaveBeenCalledWith("plex", undefined);
  });
  it("says on the one button that dry-run is on", () => {
    const steps = plan().steps.map((s) => ({ ...s, id: "reboot" }));
    render(<PlanReview plan={plan({ steps })} dryRun busy={false} error={null} onExecute={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Restart plex (dry-run)" })).toBeEnabled();
  });
  it("still needs the name typed for a shutdown and for other actions", () => {
    const withStep = (id: string) => plan().steps.map((s) => ({ ...s, id }));
    const plans = [
      plan({ steps: withStep("shutdown") }),
      plan({ steps: withStep("start"), actionId: "guest.update" }),
      plan({ steps: [...withStep("reboot"), ...withStep("shutdown")] }),
    ];
    for (const p of plans) {
      const view = render(<PlanReview plan={p} dryRun={false} busy={false} error={null} onExecute={vi.fn()} />);
      expect(screen.getByLabelText(/to confirm/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Execute" })).toBeDisabled();
      view.unmount();
    }
  });
  it("also needs the separate reclaim confirmation when records are reclaimed", async () => {
    const user = userEvent.setup();
    const onExecute = vi.fn();
    const reclaim = {
      ctid: 650,
      ip: "10.100.6.50",
      oldHostname: "old",
      confirm: "reclaim 650",
      records: [{ kind: "kea-reservation" as const, uuid: "u1", label: "10.100.6.50" }],
    };
    render(<PlanReview plan={plan({ reclaim })} dryRun={false} busy={false} error={null} onExecute={onExecute} />);
    expect(screen.getByText(/Executing sends these requests for real/)).toBeInTheDocument();
    await user.type(screen.getByLabelText(/to confirm$/), "plex");
    expect(screen.getByRole("button", { name: "Execute" })).toBeDisabled();
    await user.type(screen.getByLabelText(/approve the reclaim/), "reclaim 650");
    await user.click(screen.getByRole("button", { name: "Execute" }));
    expect(onExecute).toHaveBeenCalledWith("plex", "reclaim 650");
  });
  it("shows step results after execution and hides the confirmation form", () => {
    const done = plan({
      status: "succeeded",
      execution: {
        planId: "p",
        dryRun: true,
        status: "dry-run",
        startedAt: "2026-12-14T10:01:00.000Z",
        finishedAt: "2026-12-14T10:01:01.000Z",
        steps: [{ stepId: "power", status: "would-send", startedAt: null, finishedAt: null }],
      },
    });
    render(<PlanReview plan={done} dryRun busy={false} error={null} onExecute={() => undefined} />);
    expect(screen.getByText("Would send")).toBeInTheDocument();
    expect(screen.queryByLabelText(/to confirm/)).toBeNull();
  });
});

describe("a plan that was started", () => {
  const step = (n: number) => plan().steps.map((s) => ({ ...s, id: `s${n}`, description: `Update box ${n}` }));
  const at = "2026-12-14T10:01:00.000Z";
  const res = (n: number, status: "ok" | "failed" | "skipped", logTail?: string) => ({
    stepId: `s${n}`,
    status,
    startedAt: at,
    finishedAt: at,
    ...(logTail ? { response: { logTail } } : {}),
  });
  const run = (over: Partial<z.infer<typeof Plan>>, steps: NonNullable<z.infer<typeof Plan>["execution"]>["steps"]) => {
    const executing = over.status === "executing";
    render(
      <PlanReview
        plan={plan({
          steps: [1, 2, 3].flatMap(step),
          execution: {
            planId: plan().id,
            dryRun: false,
            status: executing ? "running" : over.status === "failed" ? "failed" : "succeeded",
            steps,
            startedAt: at,
            finishedAt: executing ? null : at,
          },
          ...over,
        })}
        dryRun={false}
        busy={false}
        error={null}
        onExecute={() => undefined}
      />,
    );
  };
  const live = { stepId: "s2", state: "running" as const, since: at, waitsFor: null, log: "" };
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("says which step it is at and shows its log as text", () => {
    run({ status: "executing", live: [{ ...live, log: "\u001b[1;92mUnpacking\u001b[m libc6\r\nSetting up" }] }, [
      res(1, "ok"),
    ]);
    expect(screen.getByText("Working on step 2 of 3")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "1 of 3 steps finished" })).toBeInTheDocument();
    expect(screen.getByText(/Unpacking libc6\s+Setting up/)).toBeInTheDocument();
    expect(["Done", "Running", "Not started"].map((t) => screen.getAllByText(t).length)).toEqual([1, 1, 1]);
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("shows container updates that run side by side, each with its own state and log", () => {
    const side = { actionId: "guest.update", status: "executing" as const };
    run(
      {
        ...side,
        live: [
          { ...live, log: "Unpacking" },
          { ...live, stepId: "s3", state: "waiting" },
        ],
      },
      [res(1, "failed", "No space left on device")],
    );
    expect(screen.getByText("1 of 3 finished (1 failed), 1 running now")).toBeInTheDocument();
    expect(["Failed", "Running", "Waiting"].map((t) => screen.getAllByText(t).length)).toEqual([1, 1, 1]);
    expect(screen.getByText("Starts when another one is done")).toBeInTheDocument();
  });
  it("says what is unknown after the hub was cut off, next to what had failed already", () => {
    const cut = {
      stepId: "internal",
      status: "failed" as const,
      error: "hub restarted",
      startedAt: at,
      finishedAt: at,
    };
    run({ actionId: "guest.update", status: "failed" }, [res(1, "failed", "E: broken"), cut]);
    expect(screen.getByRole("status")).toHaveTextContent(
      /^1 of 3 failed\.2 unknown\. Its log is below\. hub restarted/,
    );
    expect(screen.getAllByText("Unknown")).toHaveLength(2);
  });
  it("counts what failed when one container did not stop the others", () => {
    run({ actionId: "guest.update", status: "failed" }, [res(2, "ok"), res(1, "failed", "E: broken"), res(3, "ok")]);
    expect(screen.getByRole("status")).toHaveTextContent(/^1 of 3 failed\.2 done\. Its log is below\./);
  });
  it("says what it waits for", () => {
    run({ status: "executing", live: [{ ...live, state: "waiting", waitsFor: "Update packages of budget" }] }, []);
    expect(screen.getByText('Waits for "Update packages of budget"')).toBeInTheDocument();
    expect(screen.queryByText("Running")).toBeNull();
  });
  it("puts a failure at the top, with what was not started, and opens its log", () => {
    run({ status: "failed" }, [res(1, "ok"), res(2, "failed", "No space left on device"), res(3, "skipped")]);
    expect(screen.getByRole("status")).toHaveTextContent(
      /Stopped: step 2 of 3 failed\.1 done before it\. 1 not started/,
    );
    expect(screen.getByText("No space left on device").closest("details")).toHaveAttribute("open");
  });
  it("says why it was refused when no step ran, and points at no log then", () => {
    const refused = {
      stepId: "refused",
      status: "failed" as const,
      error: "Nothing was executed: the other one failed.",
    };
    run({ status: "failed" }, [{ ...refused, startedAt: at, finishedAt: at }]);
    expect(screen.getByRole("status")).toHaveTextContent(/^Failed\.Nothing was executed: the other one failed\./);
    expect(screen.queryByText(/log is below/)).toBeNull();
  });
  it("shows the error of a failed step that has no log", () => {
    run({ status: "failed" }, [{ ...res(1, "failed"), error: "HTTP 500" }, res(2, "skipped"), res(3, "skipped")]);
    expect(screen.getByRole("status")).toHaveTextContent(/step 1 of 3 failed\.2 not started\. HTTP 500/);
  });
  it("says so when everything is done", () => {
    run({ status: "succeeded" }, [res(1, "ok"), res(2, "ok"), res(3, "ok")]);
    expect(screen.getByRole("status")).toHaveTextContent("All 3 steps are done.");
  });
});
