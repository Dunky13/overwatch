import { execFileSync } from "node:child_process";
import type { AttentionItem } from "@overwatch/protocol";
import { agentCommand, agentPrompt, commonLocation, forAgent, shellQuote, silentHosts } from "./agentPrompt.ts";

const vega = { id: "h:1", name: "vega" };
const project = (id: string, path: string, host = vega): AttentionItem => ({
  id,
  severity: "warn",
  kind: "uncommitted",
  title: `${id} title`,
  detail: `${id} detail`,
  host,
  path,
  source: { type: "project", id: `${host.id}:${path}`, href: `/projects?host=${host.id}&path=${path}` },
});
const hostItem = (id: string, kind = "disk-full"): AttentionItem => ({
  id,
  severity: "critical",
  kind,
  title: `${id} title`,
  detail: `${id} detail`,
  host: vega,
  source: { type: "host", id: vega.id, href: `/hosts/${vega.id}` },
});
const ci: AttentionItem = {
  id: "ci",
  severity: "info",
  kind: "ci-failing",
  title: "ci title",
  detail: "ci detail",
  source: { type: "repo", id: "forgejo:o/r", href: "/dev" },
};

describe("agent prompt", () => {
  it("lists every item with severity, detail, host, folder and an absolute source link", () => {
    const p = agentPrompt([hostItem("a"), project("p", "/code/p"), ci], "https://ow.example");
    expect(p).toContain("these items");
    expect(p).toContain("1. [Critical] a title\n   a detail\n   On vega\n   Source: https://ow.example/hosts/h:1");
    expect(p).toContain("2. [Warning] p title\n   p detail\n   On vega in /code/p\n");
    expect(p).toContain("3. [Info] ci title\n   ci detail\n   Source: https://ow.example/dev");
    expect(p).toContain("Ask me before anything destructive");
  });

  it("leaves pairing requests to the owner", () => {
    expect(forAgent([hostItem("a"), { ...hostItem("p"), kind: "pairing-pending", host: undefined }])).toHaveLength(1);
  });

  it("starts in the folder only when every item shares host and path", () => {
    const other = { id: "h2", name: "mbp" };
    const none = new Set<string>();
    expect(commonLocation([project("a", "/p"), project("b", "/p")], none)).toEqual({ host: vega, path: "/p" });
    expect(commonLocation([project("a", "/p"), hostItem("b")], none)).toEqual({ host: vega, path: null });
    expect(commonLocation([project("a", "/p"), project("b", "/p", other)], none)).toEqual({ host: null, path: null });
    expect(commonLocation([project("a", "/p"), ci], none)).toEqual({ host: null, path: null });
    expect(commonLocation([], none)).toEqual({ host: null, path: null });
  });

  it("never suggests a host that stopped reporting, even for its stored items", () => {
    const all = [hostItem("s", "host-silent"), project("a", "/p")];
    const silent = silentHosts(all);
    expect(silent).toEqual(new Set([vega.id]));
    expect(commonLocation([project("a", "/p")], silent)).toEqual({ host: null, path: null });
    expect(commonLocation([hostItem("s", "host-silent")], silent)).toEqual({ host: null, path: null });
  });

  it("builds a command that hands a POSIX shell the exact prompt", () => {
    const prompt = "-starts with a dash\nit's \\' tricky; $(echo no) `echo no` \"q\"";
    expect(agentCommand("fix it", null)).toBe("claude -- 'fix it'");
    expect(agentCommand("x", "/srv/my app")).toBe("cd '/srv/my app' && claude -- 'x'");
    const echo = `printf %s ${shellQuote(prompt)}`;
    for (const sh of ["bash", "sh"]) expect(execFileSync(sh, ["-c", echo], { encoding: "utf8" })).toBe(prompt);
  });
});
