import { bytes, duration, percent, piThrottleFlags, relTime, sentence, shortPath } from "./format.ts";

describe("format", () => {
  it("formats bytes in decimal units", () => {
    expect(bytes(0)).toBe("0 B");
    expect(bytes(1500)).toBe("1.5 KB");
    expect(bytes(88_000_000_000)).toBe("88 GB");
    expect(bytes(null)).toBe("n/a");
  });
  it("formats percent", () => {
    expect(percent(87.6)).toBe("88%");
    expect(percent(2.71, 1)).toBe("2.7%");
    expect(percent(undefined)).toBe("n/a");
  });
  it("formats relative times in both directions", () => {
    const now = Date.parse("2026-12-14T12:00:00Z");
    expect(relTime("2026-12-14T11:55:00Z", now)).toBe("5m ago");
    expect(relTime("2026-12-11T12:00:00Z", now)).toBe("3d ago");
    expect(relTime("2026-12-19T12:00:00Z", now)).toBe("in 5d");
    expect(relTime("2026-12-14T11:59:58Z", now)).toBe("just now");
    expect(relTime(null, now)).toBe("never");
  });
  it("formats durations", () => {
    expect(duration(42)).toBe("42s");
    expect(duration(125)).toBe("2m 5s");
    expect(duration(3 * 3600 + 120)).toBe("3h 2m");
  });
  it("decodes Raspberry Pi throttling flags", () => {
    expect(piThrottleFlags(0x50005)).toEqual([
      "under-voltage now",
      "throttled now",
      "under-voltage occurred",
      "throttling occurred",
    ]);
    expect(piThrottleFlags(0)).toEqual([]);
  });
  it("shortens paths", () => {
    expect(shortPath("/Users/a/code/x/y", 2)).toBe("…/x/y");
    expect(shortPath("/a/b", 2)).toBe("/a/b");
  });
});

import { delta, tokens, usd } from "./format.ts";

describe("usage formatting", () => {
  it("compacts tokens and dollars", () => {
    expect(tokens(70_370_000_000)).toBe("70.4B");
    expect(tokens(950)).toBe("950");
    expect(tokens(2_410_000)).toBe("2.41M");
    expect(usd(255.03)).toBe("$255");
    expect(usd(12.5)).toBe("$12.50");
  });
  it("reads the hub's percentage delta", () => {
    expect(delta(165.7)).toEqual({ text: "↑ 166%", dir: "up" });
    expect(delta(-4)).toEqual({ text: "↓ 4.0%", dir: "down" });
    expect(delta(0)).toEqual({ text: "no change", dir: "flat" });
    expect(delta(null).dir).toBe("flat");
  });
});

describe("sentence", () => {
  it("capitalises and closes a hub reason fragment once", () => {
    expect(sentence("missing K8S_TOKEN")).toBe("Missing K8S_TOKEN.");
    expect(sentence("PRINT_QUEUE is not set. Run it.")).toBe("PRINT_QUEUE is not set. Run it.");
    expect(sentence("  ")).toBe("");
  });
});
