import { useState } from "react";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { TraceList } from "@overwatch/protocol";
import { api } from "../api.ts";
import { tokens } from "../format.ts";
import { HostLink, ProjectLink } from "../links.tsx";
import { projectName } from "../threadStats.ts";
import { AI_FILTERS } from "../nav.ts";
import { PageFilters } from "../pageFilters.tsx";
import { Async, Badge, Empty, PageHeader, Section, Time } from "../ui.tsx";

// MCP tools are "mcp__<server>__<tool>": shown as "server · tool", full name in the tooltip.
export const toolLabel = (name: string): string => {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[1]} · ${m[2]}` : name;
};

type Filters = { host: string; project: string; model: string; tool: string; session: string; q: string };
const NONE: Filters = { host: "", project: "", model: "", tool: "", session: "", q: "" };

// One list of pages: a refresh refetches them all from fresh cursors, so rows that move between pages are not lost.
const useTraces = (f: Filters) =>
  useInfiniteQuery({
    queryKey: ["traces", f],
    queryFn: ({ pageParam, signal }) => {
      const q = new URLSearchParams(Object.entries({ ...f, before: pageParam }).filter(([, v]) => v !== ""));
      return api(`/api/traces?${q}`, TraceList, { signal });
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.nextBefore ?? undefined,
    refetchInterval: 60_000,
    // Changing a filter keeps the list (and the form being edited) until the new results arrive.
    placeholderData: keepPreviousData,
  });

export function TracesPage() {
  const [filters, setFilters] = useState<Filters>(NONE);
  const q = useTraces(filters);
  const set = (k: keyof Filters, v: string) => setFilters({ ...filters, [k]: v });
  return (
    <>
      <PageHeader title="AI use" />
      <PageFilters label="Cost or requests" filters={AI_FILTERS} current="requests" />
      <p className="muted small page-intro">
        One row per model request, from the session logs on each machine: model, tokens and the tools it called. Prompts
        and replies are never collected.
      </p>
      <Async q={q} label="Loading traces">
        {(d) => {
          const first = d.pages[0];
          const pipeline = first?.pipeline ?? [];
          const traces = d.pages.flatMap((p) => p.traces);
          return (
            <>
              {/* Closed while all is well; a machine that stopped sending or lost requests opens it. */}
              <details
                className="drill"
                open={!pipeline.length || pipeline.some((p) => !p.capturing || p.droppedTotal > 0)}
              >
                <summary>
                  Collected from {pipeline.length} {pipeline.length === 1 ? "machine" : "machines"}, kept{" "}
                  {first?.retentionDays} days
                </summary>
                {pipeline.length === 0 ? (
                  <Empty title="No machine has sent traces yet">
                    Machines send them once their daemon is 0.1.4 or newer.
                  </Empty>
                ) : (
                  <table className="rtable" aria-label="Trace capture per machine">
                    <thead>
                      <tr>
                        <th scope="col">Machine</th>
                        <th scope="col">Capture</th>
                        <th scope="col">Requests 24 h</th>
                        <th scope="col">Tokens 24 h</th>
                        <th scope="col">Last request</th>
                        <th scope="col">Dropped</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pipeline.map((p) => (
                        <tr key={p.hostId}>
                          <th scope="row" data-label="Machine">
                            <HostLink name={p.hostName}>{p.hostName}</HostLink>
                          </th>
                          <td data-label="Capture">
                            <div>
                              <Badge tone={p.capturing ? "ok" : "warn"}>
                                {p.capturing ? "capturing" : "no recent report"}
                              </Badge>
                              <span className="muted small block">
                                last batch {p.lastBatch} · <Time iso={p.lastReportAt} />
                              </span>
                            </div>
                          </td>
                          <td data-label="Requests 24 h" className="mono">
                            {p.count24h.toLocaleString()}
                          </td>
                          <td data-label="Tokens 24 h" className="mono">
                            {tokens(p.tokens24h)}
                          </td>
                          <td data-label="Last request">
                            <Time iso={p.lastTraceAt} />
                          </td>
                          <td data-label="Dropped">
                            {p.droppedTotal > 0 ? (
                              <Badge tone="warn">{p.droppedTotal.toLocaleString()}</Badge>
                            ) : (
                              <span className="muted">none</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </details>
              <Section title="Requests">
                <Filters
                  filters={filters}
                  set={set}
                  hosts={pipeline.map((p) => [p.hostId, p.hostName] as const)}
                  projects={first?.projects ?? []}
                  models={first?.models ?? []}
                  tools={first?.tools ?? []}
                />
                {traces.length === 0 ? (
                  <Empty title="No requests match" />
                ) : (
                  <table className="rtable traces-table" aria-label="Requests">
                    <thead>
                      <tr>
                        <th scope="col">When</th>
                        <th scope="col">Model</th>
                        <th scope="col">Project</th>
                        <th scope="col">Tokens in / out</th>
                        <th scope="col">Tools</th>
                      </tr>
                    </thead>
                    <tbody>
                      {traces.map((t) => (
                        <tr key={`${t.hostId}/${t.id}`}>
                          <th scope="row" data-label="When">
                            <div>
                              <Time iso={t.at} />
                              <span className="muted small block">
                                <HostLink name={t.hostName}>{t.hostName}</HostLink> ·{" "}
                                <button
                                  type="button"
                                  className="linkish"
                                  title={`Show only session ${t.session}`}
                                  onClick={() => set("session", t.session)}
                                >
                                  session {shortSession(t.session)}
                                </button>
                              </span>
                            </div>
                          </th>
                          <td data-label="Model">
                            <div>
                              {t.model}
                              <span className="muted small block">{t.source}</span>
                            </div>
                          </td>
                          <td data-label="Project">
                            <ProjectLink hostId={t.hostId} project={t.project}>
                              {projectName(t.project)}
                            </ProjectLink>
                          </td>
                          <td data-label="Tokens in / out" className="mono">
                            <div>
                              {tokens(t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens)} /{" "}
                              {tokens(t.outputTokens)}
                              {t.cacheReadTokens > 0 ? (
                                <span className="muted small block">{tokens(t.cacheReadTokens)} cached</span>
                              ) : null}
                            </div>
                          </td>
                          <td data-label="Tools">
                            <div>
                              {t.source === "codex" ? (
                                <span className="muted">not recorded</span>
                              ) : t.tools.length === 0 ? (
                                <span className="muted">none</span>
                              ) : (
                                [...new Set(t.tools)].map((name) => (
                                  <button
                                    key={name}
                                    type="button"
                                    className="chip chip-btn"
                                    title={`Show only requests that called ${name}`}
                                    onClick={() => set("tool", name)}
                                  >
                                    {toolLabel(name)}
                                  </button>
                                ))
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {q.hasNextPage ? (
                  <button
                    type="button"
                    className="linkish attn-more"
                    disabled={q.isFetchingNextPage}
                    onClick={() => void q.fetchNextPage()}
                  >
                    {q.isFetchingNextPage ? "Loading…" : "Load older requests"}
                  </button>
                ) : null}
              </Section>
            </>
          );
        }}
      </Async>
    </>
  );
}

// Session ids are UUIDs or (Codex fallback) file paths: the last 8 characters tell them apart.
const shortSession = (s: string) => (s.length > 8 ? `…${s.slice(-8)}` : s);

function Filters({
  filters,
  set,
  hosts,
  projects,
  models,
  tools,
}: {
  filters: Filters;
  set: (k: keyof Filters, v: string) => void;
  hosts: (readonly [string, string])[];
  projects: string[];
  models: string[];
  tools: string[];
}) {
  // Search applies on submit, not per keystroke.
  const [text, setText] = useState(filters.q);
  const pick = (k: "host" | "project" | "model" | "tool", label: string, options: (readonly [string, string])[]) => (
    <label>
      {label}
      <select value={filters[k]} onChange={(e) => set(k, e.target.value)}>
        <option value="">All</option>
        {/* A value set from a row (a tool chip) stays selectable even if it left the 7-day choices. */}
        {filters[k] && !options.some(([v]) => v === filters[k]) ? (
          <option value={filters[k]}>{filters[k]}</option>
        ) : null}
        {options.map(([v, name]) => (
          <option key={v} value={v}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <form
      className="trace-filters"
      aria-label="Filter traces"
      onSubmit={(e) => {
        e.preventDefault();
        set("q", text.trim());
      }}
    >
      {pick("host", "Machine", hosts)}
      {pick(
        "project",
        "Project",
        projects.map((p) => [p, projectName(p)] as const),
      )}
      {pick(
        "model",
        "Model",
        models.map((m) => [m, m] as const),
      )}
      {pick(
        "tool",
        "Tool",
        tools.map((t) => [t, toolLabel(t)] as const),
      )}
      <span className="trace-search">
        <label>
          Search
          <input
            type="search"
            value={text}
            // The API's limit: a longer query would only fail.
            maxLength={200}
            placeholder="project, model, session, tool"
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <button type="submit" className="btn">
          Search
        </button>
      </span>
      {filters.session ? (
        <p className="trace-active">
          <span className="chip" title={filters.session}>
            session {shortSession(filters.session)}
          </span>
          <button type="button" className="linkish" onClick={() => set("session", "")}>
            Clear session
          </button>
        </p>
      ) : null}
    </form>
  );
}
