import { z } from "zod";
import { loadSetting, saveSetting } from "./persisted.ts";

const Schema = z.object({ n: z.number(), mode: z.enum(["a", "b"]) });

afterEach(() => localStorage.clear());

describe("persisted settings", () => {
  it("round-trips a valid value and removes on null", () => {
    expect(loadSetting("k", Schema)).toBeNull();
    saveSetting("k", { n: 2, mode: "b" });
    expect(loadSetting("k", Schema)).toEqual({ n: 2, mode: "b" });
    saveSetting("k", null);
    expect(localStorage.getItem("k")).toBeNull();
  });
  it("deletes data that fails the schema or is not JSON", () => {
    localStorage.setItem("k", JSON.stringify({ n: 2, mode: "z" }));
    expect(loadSetting("k", Schema)).toBeNull();
    expect(localStorage.getItem("k")).toBeNull();
    localStorage.setItem("k", "{nope");
    expect(loadSetting("k", Schema)).toBeNull();
    expect(localStorage.getItem("k")).toBeNull();
  });
});
