import { describe, expect, it } from "vitest";
import { ExecutionResult, Plan } from "@overwatch/protocol";
import { z } from "zod";
import { setPlanVersions } from "../src/actions/cluster.ts";
import type { FetchLike } from "../src/http.ts";
import { fakeFetch, fullEnv, makeApp } from "./helpers.ts";

// Trimmed copy of pi-cluster's infrastructure/system-upgrade/plans.yaml (comments are part of the test).
const PLANS = `# suc-plans.snippet.yaml — header comment
---
apiVersion: upgrade.cattle.io/v1
kind: Plan
metadata:
  name: k3s-server
  namespace: system-upgrade
  labels:
    version: keep-me
spec:
  upgrade:
    envs:
      - name: X
        version: also-keep
  version: v1.36.2+k3s1          # == fleet.yml cluster.k3s_version
  concurrency: 1
---
apiVersion: upgrade.cattle.io/v1
kind: Plan
metadata:
  name: k3s-agent
  namespace: system-upgrade
spec:
  version: v1.36.2+k3s1          # == fleet.yml cluster.k3s_version
  prepare:
    image: rancher/k3s-upgrade
    args: [prepare, k3s-server]
---
apiVersion: upgrade.cattle.io/v1
kind: Plan
metadata:
  name: os-upgrade
  namespace: system-upgrade
spec:
  version: "20261201-0000"       # bump to run again
`;

describe("setPlanVersions", () => {
  it("changes only the version lines of the named Plans, comments and quotes kept", () => {
    const { text, old } = setPlanVersions(PLANS, ["k3s-server", "k3s-agent"], "v1.37.3+k3s1");
    expect(old).toEqual(["v1.36.2+k3s1", "v1.36.2+k3s1"]);
    expect(text).toBe(PLANS.replaceAll("version: v1.36.2+k3s1 ", "version: v1.37.3+k3s1 ")); // decoys untouched
    const crlf = setPlanVersions(PLANS.replaceAll("\n", "\r\n"), ["k3s-agent"], "v1.37.3+k3s1");
    expect(crlf.old).toEqual(["v1.36.2+k3s1"]);
    const os = setPlanVersions(PLANS, ["os-upgrade"], "20261214-2300");
    expect(os.text).toContain('  version: "20261214-2300"       # bump to run again');
    expect(os.text.split("v1.36.2+k3s1").length).toBe(3); // k3s Plans untouched
    expect(() => setPlanVersions(PLANS, ["nope"], "x")).toThrow(/not found/);
  });
});

const gitopsEnv = {
  ...fullEnv,
  OVERWATCH_DRY_RUN: "false",
  FORGES: '[{"name":"git","kind":"forgejo","url":"https://git.test","tokenEnv":"FORGE_TOKEN"}]',
  FORGE_TOKEN: "read",
  CLUSTER_GITOPS_REPO: "Projects/pi-cluster",
  CLUSTER_GITOPS_TOKEN: "write",
};

describe("cluster.upgrade", () => {
  it("plans a commit + PR with the changed file and executes them in order with the write token", async () => {
    let branchExists = false;
    let applying: string[] = [];
    const f = fakeFetch((c) => {
      if (c.url === "https://k8s.test:6443/apis/upgrade.cattle.io/v1/namespaces/system-upgrade/plans")
        return { body: { items: [{ metadata: { name: "k3s-server" }, status: { applying } }] } };
      if (c.url.startsWith("https://api.github.com/repos/k3s-io/k3s/releases/tags/"))
        return c.url.endsWith("v1.37.3%2Bk3s1") ? { body: { tag_name: "v1.37.3+k3s1" } } : { status: 404, body: {} };
      if (c.url.startsWith("https://git.test/api/v1/repos/Projects/pi-cluster/branches/"))
        return branchExists ? { body: { name: "x" } } : { status: 404, body: { message: "not found" } };
      if (c.url.startsWith("https://git.test/api/v1/repos/Projects/pi-cluster/contents/infrastructure"))
        return { body: { content: Buffer.from(PLANS).toString("base64"), sha: "abc", encoding: "base64" } };
      if (c.url === "https://git.test/api/v1/repos/Projects/pi-cluster/contents" && c.method === "POST")
        return { status: 201, body: { commit: { sha: "c1" } } };
      if (c.url === "https://git.test/api/v1/repos/Projects/pi-cluster/pulls" && c.method === "POST")
        return { status: 201, body: { number: 7, html_url: "https://git.test/Projects/pi-cluster/pulls/7" } };
      return undefined;
    });
    let now = new Date("2026-12-14T23:00:00Z");
    const { app } = await makeApp({ env: gitopsEnv, fetch: f.fn, now: () => now });
    const jsonH = { "content-type": "application/json" };
    const res = await app.inject({
      method: "POST",
      url: "/api/actions/cluster.upgrade/plan",
      headers: jsonH,
      payload: { input: { target: "k3s", version: "v1.37.3+k3s1" } },
    });
    expect(res.statusCode).toBe(200);
    const p = Plan.parse(res.json());
    const commit = p.steps[0]?.request;
    if (commit?.kind !== "http") throw new Error("expected an http step");
    expect(commit).toMatchObject({ target: "gitops", method: "POST", path: "/repos/Projects/pi-cluster/contents" });
    const body = z
      .object({ new_branch: z.string(), files: z.array(z.object({ sha: z.string(), content: z.string() })) })
      .parse(commit.body);
    expect(body.new_branch).toBe("overwatch/k3s-v1.37.3-k3s1");
    expect(body.files[0]?.sha).toBe("abc");
    expect(Buffer.from(body.files[0]?.content ?? "", "base64").toString()).toContain("version: v1.37.3+k3s1 ");
    expect(p.steps[1]?.request).toMatchObject({
      path: "/repos/Projects/pi-cluster/pulls",
      body: { head: body.new_branch },
    });

    now = new Date("2026-12-14T23:07:00Z"); // confirming minutes later re-plans to the same requests
    const run = await app.inject({
      method: "POST",
      url: `/api/actions/plans/${p.id}/execute`,
      headers: jsonH,
      payload: { confirmation: "v1.37.3+k3s1" },
    });
    expect(ExecutionResult.parse(run.json()).status).toBe("succeeded");
    expect(f.calls.filter((c) => c.method === "POST").map((c) => c.url.split("/pi-cluster")[1])).toEqual([
      "/contents",
      "/pulls",
    ]);

    const plan = (input: object) =>
      app.inject({ method: "POST", url: "/api/actions/cluster.upgrade/plan", headers: jsonH, payload: { input } });
    expect((await plan({ target: "k3s", version: "v1.36.1+k3s1" })).json().message).toMatch(/not newer/);
    expect((await plan({ target: "k3s", version: "v1.36.2+k3s1" })).json().message).toMatch(/not newer/);
    expect((await plan({ target: "k3s", version: "v1.99.0+k3s1" })).statusCode).toBe(404); // not published
    const os = Plan.parse((await plan({ target: "os", label: "20261215-0900" })).json());
    expect(os.steps[1]?.request).toMatchObject({ body: { head: "overwatch/os-update-20261215-0900" } });
    expect((await plan({ target: "os", label: "20261201-0000" })).json().message).toMatch(/already has run label/);
    expect((await plan({ target: "os" })).statusCode).toBe(422); // the label is part of the input
    branchExists = true;
    expect((await plan({ target: "k3s", version: "v1.37.3+k3s1" })).statusCode).toBe(409);
    branchExists = false;
    applying = ["vega"]; // a rollout is running: no second one on top
    const busy = await plan({ target: "os", label: "20261215-0930" });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().message).toContain("k3s-server (vega)");
  });

  it("is unavailable without a GitOps repo and token", async () => {
    const { app } = await makeApp({ env: fullEnv });
    const list = (await app.inject({ method: "GET", url: "/api/actions" })).json();
    const a = list.actions.find((x: { id: string }) => x.id === "cluster.upgrade");
    expect(a).toMatchObject({ available: false });
  });
});

describe("pod logs", () => {
  it("proxies the tail of one container's log and explains a missing grant", async () => {
    const seen: string[] = [];
    const accepts: (string | undefined)[] = [];
    let status = 200;
    const fetch: FetchLike = async (url, init) => {
      seen.push(url);
      accepts.push(init.headers.accept);
      return {
        ok: status < 400,
        status,
        text: async () => (status === 200 ? "2026-12-14T10:00:00Z hello\n" : "forbidden"),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const { app } = await makeApp({ env: fullEnv, fetch });
    const url = "/api/cluster/logs?namespace=flux-system&pod=source-controller-7d9f&container=manager&tail=100";
    const ok = await app.inject({ method: "GET", url });
    expect(ok.json()).toEqual({ text: "2026-12-14T10:00:00Z hello\n", truncated: false });
    expect(seen.at(-1)).toBe(
      "https://k8s.test:6443/api/v1/namespaces/flux-system/pods/source-controller-7d9f/log?tailLines=100&limitBytes=262144&timestamps=true&previous=false&container=manager",
    );
    expect(accepts.at(-1)).toBe("*/*"); // the log endpoint answers 406 to text/plain
    status = 403;
    const denied = await app.inject({ method: "GET", url });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().message).toContain("pods/log");
    expect((await app.inject({ method: "GET", url: "/api/cluster/logs?namespace=../x&pod=a" })).statusCode).toBe(400);
  });
});
