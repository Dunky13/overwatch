import { compareK3s, k3sParts, type PlanStep } from "@overwatch/protocol";
import { z } from "zod";
import { HttpError } from "../http.ts";
import { defineAction, notConfigured, PlanError, requireHttp } from "./types.ts";

const K3sVersion = z.string().regex(/^v\d+\.\d+\.\d+\+k3s\d+$/, "a k3s version such as v1.37.3+k3s1");
// The OS run label is part of the input (the page proposes the current time), so re-planning before execute
// produces the same requests.
const RunLabel = z.string().regex(/^\d{8}-\d{4}$/, "a run label such as 20261215-0900");
const Input = z.discriminatedUnion("target", [
  z.object({ target: z.literal("k3s"), version: K3sVersion }),
  // Re-runs the os-upgrade Plan (apt full-upgrade, kernel packages held) on the nodes it selects.
  z.object({ target: z.literal("os"), label: RunLabel }),
]);

const Contents = z.object({ content: z.string(), sha: z.string(), encoding: z.literal("base64") });

const PlanStatuses = z.object({
  items: z.array(
    z.object({
      metadata: z.object({ name: z.string() }),
      status: z.object({ applying: z.array(z.string()).default([]) }).default({ applying: [] }),
    }),
  ),
});

const K3S_PLANS = ["k3s-server", "k3s-agent"];
const OS_PLAN = "os-upgrade";

/** The `version:` line directly under a document's top-level `spec:` (not in metadata, envs or prepare). */
function specVersionLine(lines: string[]): number | null {
  const spec = lines.findIndex((l) => /^spec:\s*$/.test(l));
  if (spec < 0) return null;
  let indent: number | null = null;
  for (let i = spec + 1; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (/^\s*(#.*)?\s*$/.test(l)) continue;
    const lead = l.length - l.trimStart().length;
    if (lead === 0) return null; // next top-level key: spec ended
    indent ??= lead;
    if (lead === indent && /^\s+version:/.test(l)) return i;
  }
  return null;
}

/**
 * Sets `spec.version` of the named Plans in a multi-document YAML file, keeping everything else (comments
 * included) byte for byte. Returns the new text and the old versions, or throws when a Plan is missing.
 */
export function setPlanVersions(yaml: string, plans: string[], version: string): { text: string; old: string[] } {
  const docs = yaml.split(/^---[ \t]*$/m);
  const old: string[] = [];
  const found = new Set<string>();
  const out = docs.map((doc) => {
    const name = /^\s*kind:\s*Plan\s*$/m.test(doc)
      ? /^metadata:\s*\n(?:\s+.*\n)*?\s+name:\s*(\S+)/m.exec(doc)?.[1]
      : undefined;
    if (!name || !plans.includes(name)) return doc;
    const lines = doc.split("\n");
    const at = specVersionLine(lines);
    const m = at === null ? null : /^(\s+version:\s*)("?)([^"\s#]+)("?)/.exec(lines[at] ?? "");
    if (at === null || !m) throw new PlanError(`Plan ${name} has no spec.version line to change`);
    found.add(name);
    old.push(m[3] ?? "");
    lines[at] = (lines[at] ?? "").replace(m[0], `${m[1]}${m[2]}${version}${m[4]}`);
    return lines.join("\n");
  });
  const missing = plans.filter((p) => !found.has(p));
  if (missing.length > 0) throw new PlanError(`Plan(s) not found in the GitOps file: ${missing.join(", ")}`, 404);
  return { text: out.join("---"), old };
}

// Owner decision 2026-12-14: upgrades are PRs to the cluster's GitOps repo; Flux and the system-upgrade-controller
// roll them out after the PR is merged (k3s: server, then agents; both cordon and drain).
export const clusterUpgrade = defineAction({
  id: "cluster.upgrade",
  name: "Cluster upgrade",
  description:
    "Open a PR in the cluster's GitOps repo that upgrades k3s (both upgrade Plans) or re-runs the OS update Plan.",
  integration: "k3s",
  input: Input,
  unavailable: (ctx) =>
    ctx.env.gitops ? null : "Set CLUSTER_GITOPS_REPO and CLUSTER_GITOPS_TOKEN (write access to the GitOps repo).",
  async plan(input, ctx) {
    const g = ctx.env.gitops;
    const reason = notConfigured(ctx, "gitops");
    if (!g || reason) throw new PlanError(reason ?? "GitOps repo not configured", 409);
    const repo = `/repos/${g.repo}`;
    const file = await requireHttp(ctx, "gitops").get(`${repo}/contents/${g.plansPath}`, Contents, { ref: "main" });
    const current = Buffer.from(file.content, "base64").toString("utf8");
    // Never stack rollouts: an OS run draining lyra while k3s-server has vega cordoned leaves no floor node.
    const k8s = ctx.http("k8s");
    if (k8s) {
      const plans = await k8s
        .get("/apis/upgrade.cattle.io/v1/namespaces/system-upgrade/plans", PlanStatuses)
        .catch((e: unknown) => {
          if (e instanceof HttpError && (e.status === 403 || e.status === 404)) return null;
          throw e;
        });
      const busy = (plans?.items ?? []).filter((p) => p.status.applying.length > 0);
      if (busy.length > 0)
        throw new PlanError(
          `Wait until ${busy.map((p) => `${p.metadata.name} (${p.status.applying.join(", ")})`).join("; ")} finishes upgrading`,
          409,
        );
    }
    const k3s = input.target === "k3s";
    const version = k3s ? input.version : input.label;
    const { text, old } = setPlanVersions(current, k3s ? K3S_PLANS : [OS_PLAN], version);
    const warnings: string[] = [];
    if (k3s) {
      // Never a downgrade or a sideways move: a Plan only moves forward.
      const behind = old.filter((o) => k3sParts(o) !== null && compareK3s(version, o) <= 0);
      if (behind.length > 0)
        throw new PlanError(`${version} is not newer than the pinned ${[...new Set(behind)].join(", ")}`);
      // A tag that does not exist would cordon vega and then fail to pull: check the release first.
      try {
        const res = await ctx.fetch(
          `https://api.github.com/repos/k3s-io/k3s/releases/tags/${encodeURIComponent(version)}`,
          {
            method: "GET",
            headers: { accept: "application/vnd.github+json" },
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (res.status === 404) throw new PlanError(`k3s ${version} is not a published release`, 404);
        if (!res.ok) warnings.push(`Could not confirm that k3s ${version} is published (GitHub HTTP ${res.status}).`);
      } catch (e) {
        if (e instanceof PlanError) throw e;
        warnings.push(`Could not confirm that k3s ${version} is published (${e instanceof Error ? e.message : e}).`);
      }
    } else if (old.includes(version)) {
      throw new PlanError(`The os-upgrade Plan already has run label ${version}; pick a new one`);
    }
    const branch = `overwatch/${k3s ? `k3s-${version.replace("+", "-")}` : `os-update-${version}`}`;
    // One PR per change: a branch left by an earlier plan means that PR is still open (or was not cleaned up).
    try {
      await requireHttp(ctx, "gitops").get(`${repo}/branches/${encodeURIComponent(branch)}`, z.object({}).loose());
      throw new PlanError(`Branch ${branch} already exists in ${g.repo}: merge or close that PR first`, 409);
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) throw e;
    }
    const title = k3s ? `k3s: upgrade to ${version}` : `os: run the OS update Plan (${version})`;
    const body = k3s
      ? `Planned in Overwatch. Sets \`spec.version\` of ${K3S_PLANS.join(" and ")} to \`${version}\` (was ${[...new Set(old)].join(", ")}).\n\nAfter merge, Flux applies it and the system-upgrade-controller upgrades the server, then the agents (cordon and drain). Nodes outside the Plans' selectors (burst tiers) are not touched.\n\nKeep \`fleet.yml\` \`cluster.k3s_version\` in lockstep.`
      : `Planned in Overwatch. Bumps the \`${OS_PLAN}\` Plan's run label to \`${version}\` (was ${old.join(", ")}), so the system-upgrade-controller runs it again on every node it selects: apt full-upgrade with kernel and firmware packages held, one node at a time, cordoned and drained.`;
    const steps: PlanStep[] = [
      {
        id: "commit",
        description: `Commit ${g.plansPath} on new branch ${branch} in ${g.repo}`,
        request: {
          kind: "http",
          target: "gitops",
          method: "POST",
          path: `${repo}/contents`,
          query: {},
          contentType: "json",
          body: {
            branch: "main",
            new_branch: branch,
            message: title,
            files: [
              {
                operation: "update",
                path: g.plansPath,
                sha: file.sha,
                content: Buffer.from(text, "utf8").toString("base64"),
              },
            ],
          },
        },
        preview: { file: g.plansPath, before: old, after: version },
      },
      {
        id: "pr",
        description: `Open the pull request in ${g.repo}`,
        request: {
          kind: "http",
          target: "gitops",
          method: "POST",
          path: `${repo}/pulls`,
          query: {},
          contentType: "json",
          body: { base: "main", head: branch, title, body },
        },
      },
    ];
    return { title, confirm: k3s ? version : "os-update", reclaim: null, warnings, steps };
  },
});
