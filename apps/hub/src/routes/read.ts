import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import {
  TraceList,
  TraceQuery,
  ActivityList,
  WhatsGoingOn,
  UsageQuery,
  UsageResponse,
  ApiError,
  HealthResponse,
  ProjectActivity,
  ProjectActivityQuery,
  UpdateHostRequest,
  HostSummary,
  AuditList,
  AuditQuery,
  CatalogList,
  EnrolHostRequest,
  EnrolHostResponse,
  HostDetail,
  HostList,
  IdParam,
  IntegrationDetail,
  IntegrationIdParam,
  IntegrationList,
  Me,
  MetricCatalog,
  MetricSeries,
  MetricsQuery,
  Overview,
  ProjectList,
  ProjectsQuery,
  QueueList,
  SkillList,
  ThreadList,
} from "@overwatch/protocol";
import { HUB_GIT_SHA, HUB_VERSION } from "../version.ts";
import { projectActivity } from "../commits.ts";
import { actorOf, PUBLIC } from "./guards.ts";
import { audit, listAudit } from "../actions/engine.ts";
import { listTraces } from "../traces.ts";
import { alertsFailingItem } from "../alerts.ts";
import { PlanError } from "../actions/types.ts";
import type { AppDeps } from "../app.ts";
import {
  assertExecutorAllowed,
  emptySections,
  enrolHost,
  hostDetail,
  listHosts,
  toSummary,
  updateHostSettings,
} from "../integrations/daemons/hosts.ts";
import { readRow, readSnapshot, rowToStatus } from "../integrations/store.ts";
import { listSeries, queryMetrics } from "../metrics.ts";
import { nodeMirror } from "../actions/mirror.ts";
import { recentActivity, whatsGoingOn } from "../activity.ts";
import { listPlans } from "../actions/engine.ts";
import { DAY_MS, sortAttention, unpackSnapshots } from "../attention.ts";
import { localDate, usageFor } from "../usage.ts";
import { allProjects, allSnapshots, buildOverview, integrationStatuses } from "../overview.ts";
import { eq } from "drizzle-orm";
import { hosts, skillUsageDaily } from "../db/schema.ts";
import { toJson } from "../json.ts";

// A machine without the tool leaves the section out; one that could not read it says why.
const unread = (all: ReturnType<typeof listHosts>, section: "projects" | "llmThreads" | "agentQueue") =>
  all.flatMap(({ summary, sections }) => {
    const s = sections[section];
    return s && !s.ok ? [{ hostId: summary.id, hostName: summary.name, error: s.error }] : [];
  });

export const readRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const { db } = deps;

  app.get("/api/health", { ...PUBLIC, schema: { response: { 200: HealthResponse } } }, async () => ({
    ok: true as const,
    version: HUB_VERSION,
    gitSha: HUB_GIT_SHA,
  }));

  app.get("/api/me", { schema: { response: { 200: Me } } }, async (req) => ({
    email: req.user?.email ?? "",
    devAuth: req.user?.devAuth ?? false,
  }));

  app.get("/api/overview", { schema: { response: { 200: Overview } } }, async () => {
    const o = buildOverview(db, deps.runtimes, deps.now(), deps.env.dryRun, deps.env.site.lanes, deps.releases);
    return { ...o, attention: sortAttention([...alertsFailingItem(deps.alerts), ...o.attention]) };
  });

  app.get("/api/hosts", { schema: { response: { 200: HostList } } }, async () => ({
    hosts: listHosts(db, deps.now(), deps.releases, { peaks: true }).map((h) => h.summary),
  }));

  app.get(
    "/api/hosts/:id",
    { schema: { params: IdParam, response: { 200: HostDetail, 404: ApiError } } },
    async (req, reply) => {
      const d = hostDetail(db, req.params.id, deps.now(), deps.releases);
      return d ?? reply.status(404).send({ statusCode: 404, error: "Not Found", message: "No such host" });
    },
  );

  app.post(
    "/api/hosts",
    { schema: { body: EnrolHostRequest, response: { 200: EnrolHostResponse, 409: ApiError } } },
    async (req, reply) => {
      if (listHosts(db, deps.now()).some((h) => h.row.name === req.body.name)) {
        return reply
          .status(409)
          .send({ statusCode: 409, error: "Conflict", message: "A machine with that name already exists" });
      }
      assertExecutorAllowed(req.body.roles, req.body.executor);
      const now = deps.now();
      const { hostId, token } = enrolHost(db, req.body, now);
      const row = db.select().from(hosts).where(eq(hosts.id, hostId)).get();
      if (!row) throw new Error("host vanished after insert");
      audit(db, {
        at: now,
        actor: actorOf(req),
        kind: "enrol",
        summary: `Enrolled host ${req.body.name}`,
        payload: toJson({ hostId, roles: req.body.roles, executor: req.body.executor }),
      });
      deps.bus.emit("host", hostId, now);
      return {
        host: toSummary(row, emptySections(), now, deps.releases),
        token,
      };
    },
  );

  app.patch(
    "/api/hosts/:id",
    {
      schema: {
        params: IdParam,
        body: UpdateHostRequest,
        response: { 200: HostSummary, 404: ApiError, 422: ApiError },
      },
    },
    async (req, reply) => {
      const row = db.select().from(hosts).where(eq(hosts.id, req.params.id)).get();
      if (!row) return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "No such host" });
      const now = deps.now();
      const applied = updateHostSettings(db, row, req.body);
      audit(db, {
        at: now,
        actor: actorOf(req),
        kind: "update",
        summary: `Updated host ${row.name}: roles ${applied.roles.join(",") || "(none)"}, executor ${applied.executor}`,
        payload: toJson({ hostId: row.id, ...applied }),
      });
      deps.bus.emit("host", row.id, now);
      const fresh = listHosts(db, now, deps.releases).find((x) => x.row.id === row.id);
      if (!fresh) throw new Error("host vanished after update");
      return fresh.summary;
    },
  );

  app.post(
    "/api/hosts/:id/update",
    { schema: { params: IdParam, response: { 200: HostSummary, 404: ApiError, 409: ApiError } } },
    async (req, reply) => {
      const h = listHosts(db, deps.now(), deps.releases).find((x) => x.row.id === req.params.id);
      if (!h) return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "No such host" });
      const version = h.summary.daemonVersion;
      if (!version)
        return reply
          .status(409)
          .send({ statusCode: 409, error: "Conflict", message: "This machine has not reported a daemon version yet" });
      const now = deps.now();
      db.update(hosts)
        .set({ updateRequestedFrom: version, updateRequestedAt: now })
        .where(eq(hosts.id, h.row.id))
        .run();
      audit(db, {
        at: now,
        actor: actorOf(req),
        kind: "update",
        summary: `Requested daemon update on ${h.row.name} (from ${version})`,
        payload: toJson({ hostId: h.row.id, from: version, latest: h.summary.latestDaemonVersion }),
      });
      deps.bus.emit("host", h.row.id, now);
      return listHosts(db, now, deps.releases).find((x) => x.row.id === h.row.id)?.summary ?? h.summary;
    },
  );

  app.get(
    "/api/projects/activity",
    { schema: { querystring: ProjectActivityQuery, response: { 200: ProjectActivity } } },
    async (req) => projectActivity(db, req.query.days, deps.now()),
  );

  app.get("/api/projects", { schema: { querystring: ProjectsQuery, response: { 200: ProjectList } } }, async (req) => {
    const all = allProjects(db, deps.now()).filter(
      (p) =>
        (!req.query.host || p.hostId === req.query.host) && (!req.query.filter || p.flags.includes(req.query.filter)),
    );
    return { projects: all, total: all.length, unread: unread(listHosts(db, deps.now()), "projects") };
  });

  app.get("/api/integrations", { schema: { response: { 200: IntegrationList } } }, async () => ({
    integrations: integrationStatuses(db, deps.runtimes),
  }));

  app.get(
    "/api/integrations/:id",
    { schema: { params: IntegrationIdParam, response: { 200: IntegrationDetail, 404: ApiError } } },
    async (req, reply) => {
      const rt = deps.runtimes.find((r) => r.id === req.params.id);
      if (!rt) return reply.status(404).send({ statusCode: 404, error: "Not Found", message: "No such integration" });
      return {
        status: rowToStatus(readRow(db, rt.id), { id: rt.id, name: rt.name, pollIntervalSec: rt.pollIntervalSec }),
        snapshot: readSnapshot(db, rt.id),
      };
    },
  );

  app.get("/api/metrics", { schema: { querystring: MetricsQuery, response: { 200: MetricSeries } } }, async (req) => {
    const now = deps.now().getTime();
    const to = req.query.to ? Date.parse(req.query.to) : now;
    const from = req.query.from ? Date.parse(req.query.from) : to - 6 * 3600_000;
    if (from > to) throw new PlanError("`from` must not be after `to`");
    const r = queryMetrics(db, { series: req.query.series, scope: req.query.host, from, to, now });
    return {
      series: req.query.series,
      scope: req.query.host ?? null,
      resolution: r.resolution,
      points: r.points.map((p) => ({
        t: new Date(p.t).toISOString(),
        v: p.v,
        ...(p.min !== undefined ? { min: p.min } : {}),
        ...(p.max !== undefined ? { max: p.max } : {}),
      })),
    };
  });

  app.get("/api/metrics/series", { schema: { response: { 200: MetricCatalog } } }, async () => ({
    series: listSeries(db),
  }));

  app.get("/api/threads", { schema: { response: { 200: ThreadList } } }, async () => {
    const hs = listHosts(db, deps.now());
    const threads = hs.flatMap(({ summary, sections }) =>
      sections.llmThreads?.ok
        ? sections.llmThreads.recent.map((t) => ({ ...t, hostId: summary.id, hostName: summary.name }))
        : [],
    );
    threads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const counts = hs.flatMap(({ summary, sections }) =>
      sections.llmThreads?.ok ? sections.llmThreads.counts.map((c) => ({ ...c, hostId: summary.id })) : [],
    );
    const timelines = hs.flatMap(({ summary, sections }) => {
      const l = sections.llmThreads?.ok ? sections.llmThreads : null;
      if (!l || (!l.timeline && !l.timelineError)) return [];
      return [
        {
          hostId: summary.id,
          hostName: summary.name,
          since: l.timeline?.since ?? deps.now().toISOString(),
          threads: l.timeline?.threads ?? [],
          skippedTurns: l.timeline?.skippedTurns,
          error: l.timelineError ?? null,
        },
      ];
    });
    return { threads, counts, timelines, unread: unread(hs, "llmThreads") };
  });

  app.get("/api/traces", { schema: { querystring: TraceQuery, response: { 200: TraceList } } }, async (req) =>
    listTraces(db, req.query, deps.now()),
  );

  app.get("/api/skills", { schema: { response: { 200: SkillList } } }, async () => {
    const skills = listHosts(db, deps.now()).flatMap(({ summary, sections }) =>
      sections.skills?.ok
        ? sections.skills.skills.map((s) => ({ ...s, hostId: summary.id, hostName: summary.name }))
        : [],
    );
    // A duplicate is one host loading a name from several real folders; symlinks resolve to one.
    const byName = Map.groupBy(skills, (s) => `${s.hostId}\0${s.name}`);
    const duplicates = [...byName.values()].flatMap((list) => {
      const paths = [...new Set(list.map((s) => `${s.hostName}:${s.realPath}`))];
      const name = list[0]?.name;
      return name !== undefined && paths.length > 1 ? [{ name, paths }] : [];
    });
    const since = localDate(new Date(deps.now().getTime() - 29 * DAY_MS));
    const usage = new Map<string, { hostId: string; skill: string; last30d: number; lastUsed: string | null }>();
    for (const r of db.select().from(skillUsageDaily).all()) {
      const key = `${r.hostId}\0${r.skill}`;
      const u = usage.get(key) ?? { hostId: r.hostId, skill: r.skill, last30d: 0, lastUsed: null };
      if (r.date >= since) u.last30d += r.count;
      if (u.lastUsed === null || r.date > u.lastUsed) u.lastUsed = r.date;
      usage.set(key, u);
    }
    return { skills, duplicates, usage: [...usage.values()] };
  });

  app.get("/api/queue", { schema: { response: { 200: QueueList } } }, async () => {
    const all = listHosts(db, deps.now());
    const of = (h: (typeof all)[number]) => ({ hostId: h.summary.id, hostName: h.summary.name });
    return {
      jobs: all.flatMap((h) =>
        h.sections.agentQueue?.ok ? h.sections.agentQueue.jobs.map((j) => ({ ...j, ...of(h) })) : [],
      ),
      lanes: all.flatMap((h) => {
        const q = h.sections.agentQueue;
        if (!q?.ok) return [];
        const canMove = q.canMove === undefined ? {} : { canMove: q.canMove };
        return (q.lanes ?? []).map((l) => ({ ...l, ...of(h), ...canMove }));
      }),
      unread: unread(all, "agentQueue"),
    };
  });

  app.get("/api/audit", { schema: { querystring: AuditQuery, response: { 200: AuditList } } }, async (req) => ({
    entries: listAudit(db, req.query.limit),
  }));

  app.get("/api/usage", { schema: { querystring: UsageQuery, response: { 200: UsageResponse } } }, async (req) =>
    usageFor(db, req.query, deps.now()),
  );

  app.get("/api/activity/recent", { schema: { response: { 200: ActivityList } } }, async () => {
    const hs = listHosts(db, deps.now(), deps.releases);
    return {
      items: recentActivity(
        hs.map((h) => ({ id: h.row.id, name: h.row.name, sections: h.sections })),
        unpackSnapshots(allSnapshots(db, deps.runtimes)),
      ),
    };
  });

  app.get("/api/activity/now", { schema: { response: { 200: WhatsGoingOn } } }, async () => {
    const now = deps.now();
    return whatsGoingOn(
      listHosts(db, now).map((h) => ({
        id: h.row.id,
        name: h.row.name,
        online: h.summary.online,
        sections: h.sections,
      })),
      unpackSnapshots(allSnapshots(db, deps.runtimes)),
      listPlans(db, now, 200),
      now,
    );
  });

  app.get(
    "/api/catalog/community-scripts",
    { schema: { response: { 200: CatalogList, 409: ApiError } } },
    async (_req, reply) => {
      // The PVE nodes' mirrors decide what is installable (which node has what: GET /api/homelab); the remote catalog
      // (when set) adds names/ports/descriptions.
      const mirrors = deps.env.site.lanes.map((l) => nodeMirror(db, l.node));
      const slugs = [...new Set(mirrors.flatMap((m) => ("error" in m ? [] : m.apps)))].toSorted();
      if (slugs.length === 0)
        return reply.status(409).send({
          statusCode: 409,
          error: "Conflict",
          message: mirrors.map((m) => ("error" in m ? m.error : "The script mirror is empty.")).join(" "),
        });
      const meta = new Map((await deps.catalog?.list().catch(() => []))?.map((a) => [a.slug, a]) ?? []);
      return {
        apps: slugs.map((slug) => {
          const m = meta.get(slug);
          return {
            slug,
            name: m?.name ?? slug,
            description: m?.description ?? null,
            type: "ct",
            port: m?.port ?? null,
          };
        }),
      };
    },
  );

  const streams = new Set<() => void>();
  app.addHook("onClose", async () => streams.forEach((close) => close()));
  app.get("/api/events", async (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(": connected\n\n");
    const unsubscribe = deps.bus.subscribe((c) => res.write(`event: change\ndata: ${JSON.stringify(c)}\n\n`));
    const beat = setInterval(() => res.write(": ping\n\n"), 25_000);
    const close = () => {
      clearInterval(beat);
      unsubscribe();
      streams.delete(close);
      res.end();
    };
    streams.add(close);
    req.raw.on("close", close);
  });
};
