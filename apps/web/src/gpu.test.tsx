import { render, screen } from "@testing-library/react";
import { seriesUnit } from "./series.ts";
import { Meter } from "./ui.tsx";

describe("meter peaks and GPU series", () => {
  it("draws the 24 h peak as a tick, and nothing without one", () => {
    const { container, rerender } = render(<Meter value={12} label="GPU" peak={96} />);
    expect(screen.getByRole("meter", { name: "GPU" })).toHaveAttribute("aria-valuenow", "12");
    expect(container.querySelector<HTMLElement>(".meter-peak")?.style.left).toBe("96%");
    expect(screen.getByRole("meter", { name: "GPU" })).toHaveAttribute("aria-valuetext", "12%, 24 h peak 96%");
    rerender(<Meter value={12} label="GPU" peak={null} />);
    expect(container.querySelector(".meter-peak")).toBeNull();
  });

  it("formats GPU series as percentages", () => {
    expect(seriesUnit("host.gpu")).toBe("percent");
    expect(seriesUnit("host.gpu.mem")).toBe("percent");
  });
});
