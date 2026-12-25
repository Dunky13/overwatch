// Answers GET /api/* from the fixtures. A plan can be made and practised, as on a hub in practice mode; every other
// write is refused, so the demo cannot change anything.
import { z } from "zod";
import { MetricsQuery, ProjectActivityQuery, ProjectsQuery, UsageQuery } from "@overwatch/protocol";
import {
  actions,
  activity,
  alerts,
  auditList,
  catalog,
  metricCatalog,
  metricSeries,
  plans,
  practise,
  practisePlan,
  print,
  printOptions,
  projectActivity,
  scanInfo,
  scans,
  traces,
  usage,
} from "./fixtures-data.ts";
import {
  hostDetails,
  hostSummaries,
  pairings,
  projects,
  queueList,
  skillList,
  threadList,
  unmonitored,
} from "./fixtures.ts";
import {
  goingOn,
  homelab,
  integrationDetail,
  integrationStatuses,
  overview,
  piUpdates,
  podLogs,
} from "./fixtures-integrations.ts";

export const READ_ONLY_MESSAGE = "Read-only demo: changes are disabled.";

const fail = (statusCode: number, error: string, message: string): Response =>
  Response.json({ statusCode, error, message }, { status: statusCode });

const Body = z.object({ input: z.record(z.string(), z.json()) });

type Handler = (q: URLSearchParams, id: string) => unknown;
const day = 86_400_000;
const routes: [RegExp, Handler][] = [
  [/^\/api\/me$/, () => ({ email: "demo@example.com", devAuth: false })],
  [/^\/api\/health$/, () => ({ ok: true, version: "0.2.0", gitSha: "demo" })],
  [/^\/api\/overview$/, () => overview],
  [/^\/api\/hosts$/, () => ({ hosts: hostSummaries })],
  [/^\/api\/hosts\/([^/]+)$/, (_q, id) => (Object.hasOwn(hostDetails, id) ? hostDetails[id] : undefined)],
  [/^\/api\/integrations$/, () => ({ integrations: integrationStatuses })],
  [/^\/api\/integrations\/([^/]+)$/, (_q, id) => integrationDetail(id) ?? undefined],
  [/^\/api\/metrics\/series$/, () => metricCatalog],
  [
    /^\/api\/metrics$/,
    (q) => {
      const p = MetricsQuery.safeParse(Object.fromEntries(q));
      if (!p.success) return undefined;
      const to = p.data.to ? Date.parse(p.data.to) : Date.now();
      return metricSeries(p.data.series, p.data.host ?? null, p.data.from ? Date.parse(p.data.from) : to - day, to);
    },
  ],
  [
    /^\/api\/projects$/,
    (q) => {
      const p = ProjectsQuery.safeParse(Object.fromEntries(q));
      if (!p.success) return undefined;
      const rows = projects.filter(
        (x) => (!p.data.filter || x.flags.includes(p.data.filter)) && (!p.data.host || x.hostId === p.data.host),
      );
      return { projects: rows, total: rows.length };
    },
  ],
  [
    /^\/api\/projects\/activity$/,
    (q) => {
      const p = ProjectActivityQuery.safeParse(Object.fromEntries(q));
      return p.success ? projectActivity(p.data.days) : undefined;
    },
  ],
  [/^\/api\/threads$/, () => threadList],
  [/^\/api\/skills$/, () => skillList],
  [/^\/api\/queue$/, () => queueList],
  [/^\/api\/print$/, () => print],
  [/^\/api\/print\/options$/, () => printOptions],
  [/^\/api\/scan$/, () => scanInfo],
  [/^\/api\/scans$/, () => scans],
  [/^\/api\/actions$/, () => actions],
  [/^\/api\/actions\/plans$/, () => plans],
  [/^\/api\/actions\/plans\/([^/]+)$/, (_q, id) => plans.plans.find((p) => p.id === id)],
  [/^\/api\/audit$/, () => auditList],
  [/^\/api\/catalog\/community-scripts$/, () => catalog],
  [/^\/api\/pairings$/, () => ({ pairings })],
  [/^\/api\/discovery\/unmonitored$/, () => unmonitored],
  [/^\/api\/storage\/ignored$/, () => ({ keys: [] })],
  [/^\/api\/alerts$/, () => alerts],
  [/^\/api\/activity\/recent$/, () => activity],
  [/^\/api\/activity\/now$/, () => goingOn],
  [/^\/api\/homelab$/, () => homelab],
  [
    /^\/api\/usage$/,
    (q) => {
      const p = UsageQuery.safeParse(Object.fromEntries(q));
      return p.success ? usage(p.data) : undefined;
    },
  ],
  [/^\/api\/traces$/, (q) => traces(q)],
  [/^\/api\/cluster\/logs$/, () => podLogs],
  [/^\/api\/cluster\/updates$/, () => piUpdates],
];

/** The mock answer for an /api request, or null when the request is not for the hub (let it through). */
export function mockResponse(input: RequestInfo | URL, init?: RequestInit): Response | null {
  const raw = input instanceof Request ? input.url : String(input);
  const url = new URL(raw, "http://demo.invalid");
  if (!url.pathname.startsWith("/api/")) return null;
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method === "POST") {
    const [, action] = /^\/api\/actions\/([^/]+)\/plan$/.exec(url.pathname) ?? [];
    if (action) {
      const body = Body.safeParse(typeof init?.body === "string" ? JSON.parse(init.body) : null);
      return Response.json(practisePlan(decodeURIComponent(action), body.data?.input ?? {}));
    }
    const [, id] = /^\/api\/actions\/plans\/([^/]+)\/execute$/.exec(url.pathname) ?? [];
    const result = id ? practise(id) : null;
    if (result) return Response.json(result);
  }
  if (method !== "GET") return fail(403, "Forbidden", READ_ONLY_MESSAGE);
  for (const [re, handler] of routes) {
    const m = re.exec(url.pathname);
    if (!m) continue;
    const body = handler(url.searchParams, decodeURIComponent(m[1] ?? ""));
    return body === undefined ? fail(404, "Not Found", `${url.pathname} not found in the demo`) : Response.json(body);
  }
  return fail(404, "Not Found", `${url.pathname} is not part of the demo`);
}
