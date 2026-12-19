import type { SkillView } from "@overwatch/protocol";
import type { z } from "zod";
import { bySkill, usageOf } from "./pages/Skills.tsx";

type S = z.infer<typeof SkillView>;
const s = (name: string, scope: S["scope"], path: string, realPath = path, hostId = "h1"): S => ({
  name,
  description: null,
  path,
  realPath,
  scope,
  hostId,
  hostName: hostId,
});

describe("bySkill", () => {
  it("shows a skill once, under its real folder, with links and copies as locations", () => {
    const entries = bySkill([
      s("fd", "claude", "/c/fd", "/a/fd"), // link into ~/.agents
      s("fd", "codex", "/x/fd"), // separate copy
      s("fd", "agents", "/a/fd"),
      s("rex", "claude", "/c/rex", "/a/rex"),
      s("rex", "agents", "/a/rex"),
      s("rex", "agents", "/a/rex", "/a/rex", "h2"), // other host: its own entry
    ]);
    expect(
      entries.map((e) => [e.key.replace("\0", "/"), e.main.path, e.locations.map((l) => l.path), e.copies]),
    ).toEqual([
      ["h1/fd", "/a/fd", ["/a/fd", "/x/fd", "/c/fd"], 2],
      ["h1/rex", "/a/rex", ["/a/rex", "/c/rex"], 1],
      ["h2/rex", "/a/rex", ["/a/rex"], 1],
    ]);
  });
});

describe("usageOf", () => {
  it("adds calls by bare name and as its own plugin:name, on the same host only", () => {
    const plugin = { ...s("fd", "plugin", "/p/fd"), plugin: "official@m" };
    const [e] = bySkill([s("fd", "agents", "/a/fd"), plugin]);
    if (!e) throw new Error("no entry");
    const usage = [
      { hostId: "h1", skill: "fd", last30d: 2, lastUsed: "2026-12-10" },
      { hostId: "h1", skill: "official:fd", last30d: 3, lastUsed: "2026-12-12" },
      { hostId: "h1", skill: "other:fd", last30d: 4, lastUsed: "2026-12-13" }, // another plugin's fd
      { hostId: "h1", skill: "xfd", last30d: 9, lastUsed: "2026-12-13" },
      { hostId: "h2", skill: "fd", last30d: 7, lastUsed: "2026-12-14" },
    ];
    expect(usageOf(e, usage)).toEqual({ last30d: 5, lastUsed: "2026-12-12" });
    expect(usageOf(e, [])).toEqual({ last30d: 0, lastUsed: null });
  });
});
