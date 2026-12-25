import { Link } from "react-router";
import type { z } from "zod";
import type { ActivityItem } from "@overwatch/protocol";
import { HostMark, identity } from "./identity.tsx";
import { Icon, type IconName } from "./icons.tsx";
import { useActivity } from "./queries.ts";
import { safeAppPath, safeHref } from "./url.ts";
import { Async, Badge, Empty, Time } from "./ui.tsx";

type Item = z.infer<typeof ActivityItem>;
const KIND_ICON: Record<Item["kind"], IconName> = { thread: "thread", job: "queue", pr: "git", ci: "ci" };
const KIND_LABEL: Record<Item["kind"], string> = {
  thread: "LLM thread",
  job: "Agent job",
  pr: "Pull request",
  ci: "CI run",
};

// Thumbnail = host colour field + host glyph + source icon. No screenshots needed.
export function Tile({ item }: { item: Item }) {
  const color = identity(item.host).color;
  const inner = (
    <>
      <span
        className={`thumb kind-${item.kind}`}
        style={{ color, background: `color-mix(in oklab, ${color} 16%, var(--surface))` }}
      >
        <span className="thumb-host">
          <HostMark name={item.host} size={22} />
        </span>
        <span className="thumb-glyph" title={KIND_LABEL[item.kind]}>
          <Icon name={KIND_ICON[item.kind]} size={34} />
          <span className="sr-only">{KIND_LABEL[item.kind]}</span>
        </span>
        <span className="thumb-kind-label small">{KIND_LABEL[item.kind]}</span>
        {item.failed ? (
          <span className="thumb-failed">
            {/* As serious as Home says it is: a failed job is routine, a red default branch is not. */}
            <Badge tone={item.kind === "job" ? "warn" : "bad"}>Failed</Badge>
          </span>
        ) : null}
      </span>
      <span className="tile-title" title={item.title}>
        {item.title}
      </span>
      <span className="tile-sub muted small">{item.subtitle}</span>
      <span className="tile-id">
        <span className="mono small">
          {item.agent}@{item.host}
        </span>
        <span className="muted small">
          <Time iso={item.at} />
        </span>
      </span>
    </>
  );
  const ext = safeHref(item.href);
  const app = safeAppPath(item.href);
  if (ext)
    return (
      <a className="work-tile" href={ext} target="_blank" rel="noreferrer noopener">
        {inner}
      </a>
    );
  if (app)
    return (
      <Link className="work-tile" to={app}>
        {inner}
      </Link>
    );
  return <div className="work-tile">{inner}</div>;
}

export function RecentWork({ limit, strip = false }: { limit: number; strip?: boolean }) {
  const q = useActivity();
  return (
    <Async q={q} label="Loading recent work">
      {({ items }) =>
        items.length === 0 ? (
          <Empty title="No recent work yet">
            Threads, agent jobs and pull requests from your machines appear here.
          </Empty>
        ) : (
          <ul className={strip ? "work work-strip" : "work"}>
            {items.slice(0, limit).map((it, i) => (
              <li key={`${it.kind}-${it.at}-${i}`}>
                <Tile item={it} />
              </li>
            ))}
          </ul>
        )
      }
    </Async>
  );
}
