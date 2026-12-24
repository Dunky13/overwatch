import { z } from "zod";
import type { ForgesSnapshot } from "@overwatch/protocol";
import type { ForgeConfig } from "../../env.ts";
import { createHttpClient, type FetchLike, type HttpClient } from "../../http.ts";
import { defineIntegration } from "../define.ts";

type Snapshot = z.infer<typeof ForgesSnapshot>;
type Forge = Snapshot["forges"][number];
type Ci = Forge["runs"][number]["status"];
type Repo = Forge["repos"][number];

const MAX_REPOS = 50;
const RUN_REPOS = 12;

const ForgejoRepos = z.object({
  data: z.array(
    z.looseObject({
      full_name: z.string(),
      default_branch: z.string().default("main"),
      open_issues_count: z.number().default(0),
      open_pr_counter: z.number().default(0),
      html_url: z.string(),
      archived: z.boolean().default(false),
    }),
  ),
});
const ForgejoRuns = z.object({
  workflow_runs: z
    .array(
      z.looseObject({
        id: z.number(),
        status: z.string(),
        head_branch: z.string().nullish(),
        url: z.string().nullish(),
        created_at: z.string().nullish(),
        run_started_at: z.string().nullish(),
        updated_at: z.string().nullish(),
      }),
    )
    .default([]),
});
// Tasks exist only once a runner has taken a job; runs still waiting for one are listed here.
const ForgejoWaitingRuns = z.object({
  workflow_runs: z
    .array(
      z.looseObject({
        id: z.number(),
        status: z.string(),
        created: z.string().nullish(),
        // A re-run or an approval keeps the original `created`; `updated` moves when the run starts waiting again.
        updated: z.string().nullish(),
        need_approval: z.boolean().default(false),
        prettyref: z.string().nullish(),
        html_url: z.string().nullish(),
      }),
    )
    .default([]),
});
const GithubRepos = z.array(
  z.looseObject({
    full_name: z.string(),
    default_branch: z.string().default("main"),
    open_issues_count: z.number().default(0),
    html_url: z.string(),
    archived: z.boolean().default(false),
  }),
);
const PullList = z.array(
  z.looseObject({
    number: z.number(),
    title: z.string().default(""),
    user: z.looseObject({ login: z.string().default("") }).nullish(),
    updated_at: z.string().nullish(),
    html_url: z.string().nullish(),
  }),
);
const GithubPulls = PullList;
type Pr = Forge["prs"][number];
const toPrs = (repo: string, list: z.infer<typeof PullList>): Pr[] =>
  list.flatMap((p) => {
    const at = toIso(p.updated_at);
    return at
      ? [
          {
            repo,
            number: p.number,
            title: p.title,
            author: p.user?.login ?? "",
            updatedAt: at,
            htmlUrl: p.html_url ?? null,
          },
        ]
      : [];
  });
const GithubRuns = z.object({
  workflow_runs: z
    .array(
      z.looseObject({
        id: z.number(),
        status: z.string().nullable(),
        conclusion: z.string().nullish(),
        head_branch: z.string().nullish(),
        html_url: z.string().nullish(),
        created_at: z.string().nullish(),
        run_started_at: z.string().nullish(),
        updated_at: z.string().nullish(),
      }),
    )
    .default([]),
});

export function forgejoStatus(s: string): Ci {
  if (s === "success") return "success";
  if (s === "failure") return "failure";
  if (s === "running") return "running";
  if (s === "waiting" || s === "blocked") return "queued";
  if (s === "cancelled" || s === "skipped") return "cancelled";
  return "unknown";
}
export function githubStatus(status: string | null, conclusion: string | null | undefined): Ci {
  if (status === "completed") {
    if (conclusion === "success") return "success";
    if (conclusion === "failure" || conclusion === "timed_out" || conclusion === "startup_failure") return "failure";
    if (conclusion === "cancelled" || conclusion === "skipped") return "cancelled";
    return "unknown";
  }
  if (status === "in_progress") return "running";
  if (status === "queued" || status === "waiting" || status === "pending") return "queued";
  return "unknown";
}

const toIso = (s: string | null | undefined): string | null => {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};
// A re-run keeps created_at but gets a new run_started_at, so the later of the two is when it was queued.
const laterIso = (a: string | null, b: string | null): string | null => (a && b ? (a > b ? a : b) : (a ?? b));
const duration = (start: string | null, end: string | null | undefined, status: Ci): number | null => {
  const a = start ? Date.parse(start) : NaN;
  const b = end ? Date.parse(end) : NaN;
  return status === "running" || status === "queued" || Number.isNaN(a) || Number.isNaN(b)
    ? null
    : Math.max(0, (b - a) / 1000);
};

type Client = { forge: ForgeConfig; http: HttpClient | null; error: string | null };

function client(forge: ForgeConfig, token: string | undefined, fetch: FetchLike): Client {
  if (!token) return { forge, http: null, error: `token env ${forge.tokenEnv} is not set` };
  const base = forge.kind === "forgejo" ? `${forge.url.replace(/\/$/, "")}/api/v1` : forge.url;
  const headers: Record<string, string> =
    forge.kind === "forgejo"
      ? { authorization: `token ${token}` }
      : { authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28", "user-agent": "overwatch-hub" };
  return { forge, http: createHttpClient({ baseUrl: base, headers: () => headers, fetch }), error: null };
}

async function pollForgejo(http: HttpClient): Promise<Pick<Forge, "repos" | "runs" | "prs">> {
  const prs: Pr[] = [];
  const repos = (
    await http.get("/repos/search", ForgejoRepos, { limit: String(MAX_REPOS), sort: "updated", order: "desc" })
  ).data.filter((r) => !r.archived);
  const runs: Forge["runs"] = [];
  const outRepos = repos.map((r, i): Repo => ({
    fullName: r.full_name,
    defaultBranch: r.default_branch,
    openPrs: r.open_pr_counter,
    openIssues: Math.max(0, r.open_issues_count),
    htmlUrl: r.html_url,
    defaultBranchCi: "unknown",
    detailsRead: i < RUN_REPOS,
  }));
  await Promise.all(
    outRepos.slice(0, RUN_REPOS).map(async (repo) => {
      const [res, waiting] = await Promise.all([
        http.get(`/repos/${repo.fullName}/actions/tasks`, ForgejoRuns, { limit: "10" }).catch(() => null),
        http
          .get(`/repos/${repo.fullName}/actions/runs`, ForgejoWaitingRuns, { status: "waiting", limit: "10" })
          .catch(() => null),
      ]);
      if (repo.openPrs > 0) {
        const pulls = await http
          .get(`/repos/${repo.fullName}/pulls`, PullList, { state: "open", limit: "10" })
          .catch(() => []);
        prs.push(...toPrs(repo.fullName, pulls));
      }
      const list = (res?.workflow_runs ?? []).map((w) => {
        const status = forgejoStatus(w.status);
        const startedAt = toIso(w.run_started_at ?? w.created_at);
        return {
          repo: repo.fullName,
          id: String(w.id),
          status,
          branch: w.head_branch ?? null,
          startedAt,
          durationSec: duration(startedAt, w.updated_at, status),
          htmlUrl: w.url ?? null,
        };
      });
      const queued = (waiting?.workflow_runs ?? [])
        // Our own status check too, in case a Forgejo version ignores the `status` filter.
        .filter((w) => w.status === "waiting" && !w.need_approval)
        .map((w) => ({
          repo: repo.fullName,
          id: `run-${w.id}`,
          status: "queued" as const,
          branch: w.prettyref ?? null,
          queuedAt: laterIso(toIso(w.created), toIso(w.updated)),
          startedAt: null,
          durationSec: null,
          htmlUrl: w.html_url ?? null,
        }));
      runs.push(...queued, ...list);
      repo.defaultBranchCi = list.find((r) => r.branch === repo.defaultBranch)?.status ?? "unknown";
    }),
  );
  return { repos: outRepos, runs, prs };
}

async function pollGithub(http: HttpClient): Promise<Pick<Forge, "repos" | "runs" | "prs">> {
  const prs: Pr[] = [];
  const repos = (await http.get("/user/repos", GithubRepos, { per_page: String(MAX_REPOS), sort: "pushed" })).filter(
    (r) => !r.archived,
  );
  const runs: Forge["runs"] = [];
  const outRepos = repos.map((r, i): Repo => ({
    fullName: r.full_name,
    defaultBranch: r.default_branch,
    openPrs: 0,
    openIssues: r.open_issues_count,
    htmlUrl: r.html_url,
    defaultBranchCi: "unknown",
    detailsRead: i < RUN_REPOS,
  }));
  await Promise.all(
    outRepos.slice(0, RUN_REPOS).map(async (repo) => {
      const [pulls, res] = await Promise.all([
        http.get(`/repos/${repo.fullName}/pulls`, GithubPulls, { state: "open", per_page: "100" }).catch(() => {
          repo.detailsRead = false; // not "0 pull requests"
          return [];
        }),
        http.get(`/repos/${repo.fullName}/actions/runs`, GithubRuns, { per_page: "10" }).catch(() => null),
      ]);
      repo.openPrs = pulls.length;
      prs.push(...toPrs(repo.fullName, pulls));
      repo.openIssues = Math.max(0, repo.openIssues - pulls.length); // GitHub counts PRs as issues
      const list = (res?.workflow_runs ?? []).map((w) => {
        const status = githubStatus(w.status, w.conclusion);
        const startedAt = toIso(w.run_started_at);
        return {
          repo: repo.fullName,
          id: String(w.id),
          status,
          branch: w.head_branch ?? null,
          // Only "queued" waits for a runner; waiting/pending wait on an approval, environment or concurrency rule.
          ...(w.status === "queued" ? { queuedAt: laterIso(toIso(w.created_at), startedAt) } : {}),
          startedAt,
          durationSec: duration(startedAt, w.updated_at, status),
          htmlUrl: w.html_url ?? null,
        };
      });
      runs.push(...list);
      repo.defaultBranchCi = list.find((r) => r.branch === repo.defaultBranch)?.status ?? "unknown";
    }),
  );
  return { repos: outRepos, runs, prs };
}

export const forges = defineIntegration({
  id: "forges",
  name: "Forges (Forgejo, GitHub)",
  pollIntervalSec: 120,
  configure({ env, fetch }) {
    if (env.forges.length === 0) return { ok: false, reason: "FORGES not set" };
    return { ok: true, client: env.forges.map((f) => client(f.config, f.token, fetch)) };
  },
  async poll(clients) {
    const results = await Promise.all(
      clients.map(async (c): Promise<Forge> => {
        const base = { name: c.forge.name, kind: c.forge.kind, url: c.forge.url };
        if (!c.http) return { ...base, error: c.error, repos: [], runs: [], prs: [] };
        try {
          const r = c.forge.kind === "forgejo" ? await pollForgejo(c.http) : await pollGithub(c.http);
          return { ...base, error: null, ...r };
        } catch (e) {
          return { ...base, error: e instanceof Error ? e.message : String(e), repos: [], runs: [], prs: [] };
        }
      }),
    );
    if (results.length > 0 && results.every((f) => f.error))
      throw new Error(results.map((f) => `${f.name}: ${f.error}`).join("; "));
    return { forges: results };
  },
  metrics(d, ctx) {
    const ts = ctx.now().getTime();
    return d.forges.flatMap((f) => {
      const byRepo = Map.groupBy(f.runs, (r) => r.repo);
      return [
        ...f.repos.map((r) => ({ series: "pr.open", scope: r.fullName, ts, value: r.openPrs })),
        ...[...byRepo].flatMap(([repo, runs]) => {
          const done = runs.filter((r) => r.status === "success" || r.status === "failure");
          const durs = done.flatMap((r) => (r.durationSec === null ? [] : [r.durationSec]));
          return [
            ...(done.length > 0
              ? [
                  {
                    series: "ci.pass_rate",
                    scope: repo,
                    ts,
                    value: (done.filter((r) => r.status === "success").length / done.length) * 100,
                  },
                ]
              : []),
            ...(durs.length > 0
              ? [{ series: "ci.duration", scope: repo, ts, value: durs.reduce((a, b) => a + b, 0) / durs.length }]
              : []),
          ];
        }),
      ];
    });
  },
});
