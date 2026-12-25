import { useState } from "react";
import { Link } from "react-router";
import type { GoingOn, WhatsGoingOn as Now } from "@overwatch/protocol";
import { useWhatsGoingOn } from "./queries.ts";
import { safeAppPath, safeHref } from "./url.ts";
import { Async, Section, Time } from "./ui.tsx";

const KIND: Record<GoingOn["kind"], string> = {
  thread: "Agent",
  job: "Agent job",
  ci: "CI run",
  action: "By Overwatch",
};
// Shape and word, so the outcome does not hang on colour alone.
const STATE: Record<GoingOn["state"], [glyph: string, tone: string, word: string]> = {
  running: ["▶", "info", "Running"],
  done: ["✓", "ok", "Done"],
  failed: ["■", "bad", "Failed"],
  stopped: ["○", "muted", "Stopped"],
};
// Home lists a failed agent job as something to look at, not as urgent.
const JOB_FAILED: (typeof STATE)["failed"] = ["▲", "warn", "Failed"];
const SHOWN = 5;
const HOME_ENDED = 40;

function Row({ item }: { item: GoingOn }) {
  const [glyph, tone, word] = item.kind === "job" && item.state === "failed" ? JOB_FAILED : STATE[item.state];
  const inner = (
    <>
      <span className={`going-state tone-text-${tone}`} aria-hidden="true">
        {glyph}
      </span>
      <span className="attn-text">
        <strong>{item.title}</strong>
        <span className="muted small">
          {item.state === "running" ? <span className="sr-only">{word}: </span> : `${word}: `}
          {KIND[item.kind]}
          {item.project ? ` in ${item.project}` : ""}
          {item.kind === "action" || !item.where ? "" : `, on ${item.where}`}
        </span>
      </span>
      <span className="going-age muted small">
        {item.state === "running" ? "started " : ""}
        <Time iso={item.at} />
      </span>
    </>
  );
  const app = safeAppPath(item.href);
  const ext = safeHref(item.href);
  if (app)
    return (
      <Link className="attn-row" to={app}>
        {inner}
      </Link>
    );
  return ext ? (
    <a className="attn-row" href={ext} target="_blank" rel="noreferrer noopener">
      {inner}
    </a>
  ) : (
    <div className="attn-row">{inner}</div>
  );
}

function Rows({ items, label }: { items: GoingOn[]; label: string }) {
  const [all, setAll] = useState(false);
  return (
    <>
      <ul className="attn-list" aria-label={label}>
        {(all ? items : items.slice(0, SHOWN)).map((i) => (
          <li key={i.id}>
            <Row item={i} />
          </li>
        ))}
      </ul>
      {items.length > SHOWN ? (
        <button type="button" className="linkish attn-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${items.length - SHOWN} more`}
        </button>
      ) : null}
    </>
  );
}

export function GoingOnSections({ running, waiting, ended, queue = "/queue" }: Now & { queue?: string }) {
  return (
    <>
      <Section
        title="Running now"
        aside={
          waiting > 0 ? (
            <Link className="small" to={queue}>
              {waiting} more waiting
            </Link>
          ) : null
        }
      >
        {running.length === 0 ? (
          <p className="muted">Nothing is running.</p>
        ) : (
          <Rows items={running} label="Running now, newest first" />
        )}
      </Section>
      <Section title="Finished in the last day">
        {ended.length === 0 ? (
          <p className="muted">Nothing finished since yesterday.</p>
        ) : (
          <Rows items={ended} label="Finished in the last day, newest first" />
        )}
      </Section>
    </>
  );
}

/** What is going on, where: what runs now, and what ended in the last day and how. */
export function WhatsGoingOn() {
  const q = useWhatsGoingOn();
  return (
    // Keeps its place while loading, so what stands under it does not jump.
    <div className={q.isPending ? "going-loading" : undefined}>
      <Async q={q} label="Loading what is going on">
        {(now) => <GoingOnSections {...now} ended={now.ended.slice(0, HOME_ENDED)} />}
      </Async>
    </div>
  );
}
