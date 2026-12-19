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
  it("also needs the separate reclaim confirmation when records are reclaimed", async () => {
    const user = userEvent.setup();
    const onExecute = vi.fn();
    const reclaim = {
      ctid: 650,
      ip: "10.100.80.50",
      oldHostname: "old",
      confirm: "reclaim 650",
      records: [{ kind: "kea-reservation" as const, uuid: "u1", label: "10.100.80.50" }],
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
