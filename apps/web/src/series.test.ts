import { mergeSeries, seriesUnit } from "./series.ts";

describe("mergeSeries", () => {
  const A = [
    { t: 0, v: 10 },
    { t: 1000, v: 20 },
    { t: 70_000, v: 30 },
  ];
  const B = [{ t: 500, v: 50 }];
  it("buckets different sources and averages within a source first", () => {
    expect(mergeSeries([A, B], 60_000, "avg")).toEqual([
      { t: 0, v: 32.5 },
      { t: 60_000, v: 30 },
    ]);
    expect(mergeSeries([A, B], 60_000, "sum")).toEqual([
      { t: 0, v: 65 },
      { t: 60_000, v: 30 },
    ]);
    expect(mergeSeries([A, B], 60_000, "max")[0]?.v).toBe(50);
  });
  it("handles empty input", () => expect(mergeSeries([[], []], 1000, "sum")).toEqual([]));
  it("infers units", () => {
    expect(seriesUnit("host.cpu")).toBe("percent");
    expect(seriesUnit("host.net.rx")).toBe("bytesPerSec");
    expect(seriesUnit("gateway.delay")).toBe("ms");
    expect(seriesUnit("projects.dirty")).toBe("count");
  });
});
