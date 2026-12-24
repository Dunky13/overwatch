import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ActionList,
  ActivityList,
  AlertsStatus,
  AuditList,
  CatalogList,
  HealthResponse,
  HomelabView,
  HostDetail,
  HostList,
  IgnoredVolumes,
  IntegrationDetail,
  IntegrationList,
  MetricCatalog,
  MetricSeries,
  Me,
  Overview,
  PairingList,
  PiUpdateList,
  Plan,
  PodLogs,
  PrintOptionList,
  PrintStatus,
  ProjectActivity,
  ProjectList,
  QueueList,
  ScanInfo,
  ScanResult,
  SkillList,
  ThreadList,
  TraceList,
  UnmonitoredList,
  UsageResponse,
  WhatsGoingOn,
} from "@overwatch/protocol";
import { ApiErrorX } from "../schemas.ts";
import { hostIds } from "./fixtures.ts";
import { mockResponse, READ_ONLY_MESSAGE } from "./mock.ts";

const PlanList = z.object({ plans: z.array(Plan) });
const from = new Date(Date.now() - 86_400_000).toISOString();

// Every GET the app makes (queries.ts and the pages) with the schema it parses the answer with.
const gets: [string, z.ZodType][] = [
  ["/api/me", Me],
  ["/api/health", HealthResponse],
  ["/api/overview", Overview],
  ["/api/hosts", HostList],
  ...hostIds.map((id): [string, z.ZodType] => [`/api/hosts/${id}`, HostDetail]),
  ["/api/integrations", IntegrationList],
  ...["daemons", "proxmox", "opnsense", "forges", "k3s", "tailscale", "printer", "printer3d"].map(
    (id): [string, z.ZodType] => [`/api/integrations/${id}`, IntegrationDetail],
  ),
  ["/api/metrics/series", MetricCatalog],
  ["/api/projects?", ProjectList],
  ["/api/projects?filter=dirty&host=atlas", ProjectList],
  ["/api/projects/activity?days=90", ProjectActivity],
  ["/api/threads", ThreadList],
  ["/api/skills", SkillList],
  ["/api/queue", QueueList],
  ["/api/print", PrintStatus],
  ["/api/print/options", PrintOptionList],
  ["/api/scan", ScanInfo],
  ["/api/scans", ScanResult],
  ["/api/actions", ActionList],
  ["/api/actions/plans", PlanList],
  ["/api/actions/plans/5f0c2d1a-3b4e-4f60-8a71-92b3c4d5e6f7", Plan],
  ["/api/audit?limit=100", AuditList],
  ["/api/catalog/community-scripts", CatalogList],
  ["/api/pairings", PairingList],
  ["/api/discovery/unmonitored", UnmonitoredList],
  ["/api/storage/ignored", IgnoredVolumes],
  ["/api/alerts", AlertsStatus],
  ["/api/activity/recent", ActivityList],
  ["/api/activity/now", WhatsGoingOn],
  ["/api/homelab", HomelabView],
  ["/api/traces?limit=100", TraceList],
  ["/api/traces?model=claude-opus-5-5&q=read", TraceList],
  ["/api/cluster/updates", PiUpdateList],
  ["/api/cluster/logs?namespace=monitoring&pod=photo-sync-28934100-h7k2d&tail=300&previous=false", PodLogs],
  ...(["today", "7d", "30d", "90d", "6m"] as const).flatMap((range) =>
    (["host", "model", "project", "source"] as const).flatMap((groupBy) =>
      (["tokens", "cost"] as const).map((metric): [string, z.ZodType] => [
        `/api/usage?${new URLSearchParams({ range, groupBy, metric })}`,
        UsageResponse,
      ]),
    ),
  ),
];

// Every series and scope the catalog lists, over the three ranges the pages ask for.
const catalog = z.parse(MetricCatalog, await mockResponse("/api/metrics/series")?.json());
for (const s of catalog.series)
  for (const scope of s.scopes)
    gets.push([`/api/metrics?${new URLSearchParams({ series: s.series, host: scope, from })}`, MetricSeries]);

describe("demo fixtures match the hub contract", () => {
  it.each(gets)("GET %s", async (path, schema) => {
    const res = mockResponse(path);
    expect(res?.status).toBe(200);
    const parsed = schema.safeParse(await res?.json());
    expect(parsed.error?.issues).toBeUndefined();
  });

  it("refuses every write with the hub's error shape", async () => {
    for (const method of ["POST", "PATCH", "DELETE", "PUT"]) {
      const res = mockResponse("/api/hosts/atlas", { method });
      expect(res?.status).toBe(403);
      expect(ApiErrorX.parse(await res?.json()).message).toBe(READ_ONLY_MESSAGE);
    }
  });

  it("answers an unknown route with a 404 error body and ignores other URLs", async () => {
    const res = mockResponse("/api/nope");
    expect(res?.status).toBe(404);
    expect(ApiErrorX.safeParse(await res?.json()).success).toBe(true);
    expect(mockResponse("/assets/index.js")).toBeNull();
  });
});
