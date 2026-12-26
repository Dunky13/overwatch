import { waitsForRunner } from "@overwatch/protocol";
import { duration, minutesShort, plural, relTime } from "./format.ts";
import type { Forge } from "./projects.ts";
import { Badge, ExtLink, Time, type Tone } from "./ui.tsx";

type Repo = Forge["repos"][number];
type Run = Forge["runs"][number];

const CI_TONE: Record<string, Tone> = {
  success: "ok",
  failure: "bad",
  running: "info",
  queued: "info",
  cancelled: "muted",
  unknown: "muted",
};
/** In the words of the rest of the app, not those of the forge. */
const CI_WORD: Record<string, string> = {
  success: "Passed",
  failure: "Failed",
  running: "Running",
  queued: "Queued",
  cancelled: "Cancelled",
  unknown: "No runs",
};
export function RepoRow({ r }: { r: Repo }) {
  return (
    <li className="row">
      <span className="row-main">
        <ExtLink href={r.htmlUrl}>
          <strong>{r.fullName}</strong>
        </ExtLink>
        <span className="muted small mono">{r.defaultBranch}</span>
      </span>
      {r.detailsRead === false ? (
        <span className="muted small">CI and pull requests not checked</span>
      ) : (
        <>
          <span className="row-state">
            <Badge tone={CI_TONE[r.defaultBranchCi] ?? "muted"}>{CI_WORD[r.defaultBranchCi]}</Badge>
          </span>
          <span className="row-num mono small">{plural(r.openPrs, "PR")}</span>
          <span className="row-num mono small">{plural(r.openIssues, "issue")}</span>
        </>
      )}
    </li>
  );
}

export function PrRow({ p, repo }: { p: Forge["prs"][number]; repo?: string }) {
  return (
    <li className="row">
      <span className="row-main">
        <ExtLink href={p.htmlUrl}>{p.title}</ExtLink>
        <span className="muted small">
          {repo ? `${repo} ` : "Pull request "}#{p.number} by {p.author}
        </span>
      </span>
      <span className="row-age muted small">
        <Time iso={p.updatedAt} />
      </span>
    </li>
  );
}

// On a project's page the branch tells the runs apart, not the repository.
export function CiRun({ r, onProject = false }: { r: Run; onProject?: boolean }) {
  return (
    <li className="row">
      <span className="row-main">
        <ExtLink href={r.htmlUrl}>
          {onProject ? (
            <>
              CI run{r.branch ? ` of ${r.branch}` : ""}
              <span className="sr-only">, {r.startedAt ? `started ${relTime(r.startedAt)}` : "not started"}</span>
            </>
          ) : (
            r.repo
          )}
        </ExtLink>
        {onProject ? null : <span className="muted small mono">{r.branch ?? ""}</span>}
      </span>
      <span className="row-state">
        <Badge tone={CI_TONE[r.status] ?? "muted"}>{r.status === "unknown" ? "Unknown" : CI_WORD[r.status]}</Badge>
      </span>
      <span className="row-age muted small">
        <Time iso={r.startedAt} />
      </span>
      <span className="row-num mono small">{duration(r.durationSec)}</span>
    </li>
  );
}

/** "2 queued, oldest 42 min": runs that wait for a runner, not those that wait for an approval. */
export function queuedCi(runs: Run[], now = Date.now()): string | null {
  const queued = runs.filter(waitsForRunner);
  const times = queued.flatMap((r) => {
    const t = Date.parse(r.queuedAt ?? "");
    return Number.isNaN(t) ? [] : [t];
  });
  if (queued.length === 0) return null;
  return `${queued.length} queued${times.length > 0 ? `, oldest ${minutesShort(now - Math.min(...times))}` : ""}`;
}
