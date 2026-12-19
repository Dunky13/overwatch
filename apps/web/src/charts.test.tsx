import { render, screen } from "@testing-library/react";
import { niceMax, StackedBars } from "./charts.tsx";

describe("chart axes", () => {
  it("rounds the top to a number whose half is round too", () => {
    expect([3.83e6, 1.91e6, 100, 101, 7, 0.3].map((v) => niceMax(v))).toEqual([4e6, 2e6, 100, 200, 10, 0.4]);
    // Whole-number data (thread counts) never gets a "0.5" midpoint.
    expect([1, 0, 3, 5, 7, 45].map((v) => niceMax(v, true))).toEqual([2, 2, 4, 10, 10, 50]);
  });

  it("labels the axis with the rounded top and midpoint", () => {
    render(
      <StackedBars
        label="Tokens per day"
        format={(n) => `${n / 1e6}M`}
        groups={[{ key: "d1", label: "Dec 18", segs: [{ name: "opus", v: 3.83e6, color: "#000" }] }]}
      />,
    );
    expect(screen.getByText("4M")).toBeInTheDocument();
    expect(screen.getByText("2M")).toBeInTheDocument();
  });
});
