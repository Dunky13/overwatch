import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  AcknowledgeRequest,
  AlertsStatus,
  ActionList,
  ActivityList,
  WhatsGoingOn,
  AuditList,
  CatalogList,
  EnrolHostRequest,
  EnrolHostResponse,
  ExecuteRequest,
  ExecutionResult,
  HealthResponse,
  HostDetail,
  HostList,
  HomelabView,
  HostRole,
  PiUpdateList,
  Plan,
  HostSummary,
  IgnoredVolumes,
  IntegrationDetail,
  PodLogs,
  IntegrationList,
  MetricCatalog,
  MetricSeries,
  Me,
  Overview,
  ProjectFlag,
  ProjectList,
  PairingList,
  PrintOptionList,
  PrintStatus,
  ScanInfo,
  ScanResult,
  ProjectActivity,
  QueueList,
  UnmonitoredList,
  UsageResponse,
  SkillList,
  ThreadList,
  WakeDeviceInput,
} from "@overwatch/protocol";
import { api } from "./api.ts";

// Query keys: first element is the resource; SSE events invalidate by resource (see events.ts).
export const keys = {
  me: ["me"],
  overview: ["overview"],
  hosts: ["hosts"],
  host: (id: string) => ["host", id],
  projects: (filter: string | undefined, host: string | undefined) => ["projects", filter ?? "", host ?? ""],
  integrations: ["integrations"],
  integration: (id: string) => ["integration", id],
  metricSeries: ["metric-series"],
  metric: (series: string, host: string, from: string) => ["metric", series, host, from],
  threads: ["threads"],
  skills: ["skills"],
  queue: ["queue"],
  actions: ["actions"],
  plans: ["plans"],
  plan: (id: string) => ["plan", id],
  audit: ["audit"],
  catalog: ["catalog"],
  pairings: ["pairings"],
  unmonitored: ["discovery"],
  ignoredVolumes: ["storage-ignored"],
  print: ["print"],
  printOptions: ["print", "options"],
  scan: ["scan"],
  scans: ["scans"],
  alerts: ["alerts"],
  homelab: ["homelab"],
  piUpdates: ["pi-updates"],
} as const;

const PlanList = z.object({ plans: z.array(Plan) });
type IntegrationId = z.infer<typeof IntegrationList>["integrations"][number]["id"];

export const useMe = () =>
  useQuery({
    queryKey: keys.me,
    queryFn: ({ signal }) => api("/api/me", Me, { signal }),
    retry: false,
    staleTime: 5 * 60_000,
  });
export const useOverview = () =>
  useQuery({ queryKey: keys.overview, queryFn: ({ signal }) => api("/api/overview", Overview, { signal }) });
export const useHosts = () =>
  useQuery({ queryKey: keys.hosts, queryFn: ({ signal }) => api("/api/hosts", HostList, { signal }) });
export const hostQuery = (id: string) => ({
  queryKey: keys.host(id),
  queryFn: ({ signal }: { signal: AbortSignal }) => api(`/api/hosts/${encodeURIComponent(id)}`, HostDetail, { signal }),
});
export const useHost = (id: string) => useQuery(hostQuery(id));
export const useHostDetails = (ids: string[]) => useQueries({ queries: ids.map(hostQuery) });
export const useProjects = (filter?: z.infer<typeof ProjectFlag>, host?: string) =>
  useQuery({
    queryKey: keys.projects(filter, host),
    queryFn: ({ signal }) => {
      const q = new URLSearchParams();
      if (filter) q.set("filter", filter);
      if (host) q.set("host", host);
      return api(`/api/projects?${q}`, ProjectList, { signal });
    },
    placeholderData: keepPreviousData,
  });
export const useIntegrations = () =>
  useQuery({
    queryKey: keys.integrations,
    queryFn: ({ signal }) => api("/api/integrations", IntegrationList, { signal }),
  });
export const useIntegration = (id: IntegrationId) =>
  useQuery({
    queryKey: keys.integration(id),
    queryFn: ({ signal }) => api(`/api/integrations/${id}`, IntegrationDetail, { signal }),
  });
export const useMetricCatalog = () =>
  useQuery({
    queryKey: keys.metricSeries,
    queryFn: ({ signal }) => api("/api/metrics/series", MetricCatalog, { signal }),
  });
// `fromMs` is a stable range start (callers round it) so the key does not change on every render.
export const metricQuery = (series: string, host: string | undefined, fromMs: number) => ({
  queryKey: keys.metric(series, host ?? "", String(fromMs)),
  queryFn: ({ signal }: { signal: AbortSignal }) => {
    const q = new URLSearchParams({ series, from: new Date(fromMs).toISOString() });
    if (host) q.set("host", host);
    return api(`/api/metrics?${q}`, MetricSeries, { signal });
  },
  staleTime: 30_000,
});
export const useMetric = (series: string | undefined, host: string | undefined, fromMs: number) =>
  useQuery({ ...metricQuery(series ?? "", host, fromMs), enabled: Boolean(series), placeholderData: keepPreviousData });
export const useThreads = () =>
  useQuery({ queryKey: keys.threads, queryFn: ({ signal }) => api("/api/threads", ThreadList, { signal }) });
export const useSkills = () =>
  useQuery({ queryKey: keys.skills, queryFn: ({ signal }) => api("/api/skills", SkillList, { signal }) });
export const useQueue = () =>
  useQuery({ queryKey: keys.queue, queryFn: ({ signal }) => api("/api/queue", QueueList, { signal }) });
// Polls so a printer switched on (or a job that finished) shows up without a reload.
export const usePrint = () =>
  useQuery({
    queryKey: keys.print,
    queryFn: ({ signal }) => api("/api/print", PrintStatus, { signal }),
    refetchInterval: 10_000,
  });
// The queue's PPD options change only with the printer, so keep them for the session.
export const usePrintOptions = (enabled: boolean) =>
  useQuery({
    queryKey: keys.printOptions,
    queryFn: ({ signal }) => api("/api/print/options", PrintOptionList, { signal }),
    enabled,
    retry: false,
    staleTime: 10 * 60_000,
  });
// Polls so a scanner switched on (or a feeder loaded) shows up without a reload.
export const useScanInfo = () =>
  useQuery({
    queryKey: keys.scan,
    queryFn: ({ signal }) => api("/api/scan", ScanInfo, { signal }),
    refetchInterval: 10_000,
  });
export const useScans = () =>
  useQuery({ queryKey: keys.scans, queryFn: ({ signal }) => api("/api/scans", ScanResult, { signal }) });
export const useActions = () =>
  useQuery({ queryKey: keys.actions, queryFn: ({ signal }) => api("/api/actions", ActionList, { signal }) });
export const usePlans = () =>
  useQuery({ queryKey: keys.plans, queryFn: ({ signal }) => api("/api/actions/plans", PlanList, { signal }) });
export const useAudit = () =>
  useQuery({ queryKey: keys.audit, queryFn: ({ signal }) => api("/api/audit?limit=100", AuditList, { signal }) });
export const useCatalog = (enabled: boolean) =>
  useQuery({
    queryKey: keys.catalog,
    queryFn: ({ signal }) => api("/api/catalog/community-scripts", CatalogList, { signal }),
    enabled,
    retry: false,
  });

// While an execution runs server-side, poll the plan until it settles.
/** `starting`: its execution was just asked for, and the answer may take a while. */
export const usePlan = (id: string | null, starting = false) =>
  useQuery({
    queryKey: keys.plan(id ?? ""),
    queryFn: ({ signal }) => api(`/api/actions/plans/${id}`, Plan, { signal }),
    enabled: Boolean(id),
    refetchInterval: (q) => (starting || q.state.data?.status === "executing" ? 1500 : false),
  });

export function useCreatePlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ actionId, input }: { actionId: string; input: unknown }) =>
      api(`/api/actions/${encodeURIComponent(actionId)}/plan`, Plan, { method: "POST", body: { input } }),
    onSuccess: (plan) => {
      qc.setQueryData(keys.plan(plan.id), plan);
      void qc.invalidateQueries({ queryKey: keys.plans });
    },
  });
}

export function useExecutePlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ planId, ...body }: { planId: string } & z.input<typeof ExecuteRequest>) =>
      api(`/api/actions/plans/${planId}/execute`, ExecutionResult, { method: "POST", body }),
    onSettled: (_r, _e, v) => {
      void qc.invalidateQueries({ queryKey: keys.plan(v.planId) });
      void qc.invalidateQueries({ queryKey: keys.plans });
      void qc.invalidateQueries({ queryKey: keys.audit });
    },
  });
}

export function useEnrolHost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: z.input<typeof EnrolHostRequest>) =>
      api("/api/hosts", EnrolHostResponse, { method: "POST", body }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.hosts }),
  });
}

export const useHealth = () =>
  useQuery({
    queryKey: ["health"],
    queryFn: ({ signal }) => api("/api/health", HealthResponse, { signal }),
    staleTime: 5 * 60_000,
  });

export function useUpdateHost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api(`/api/hosts/${encodeURIComponent(id)}/update`, HostSummary, { method: "POST", body: {} }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.hosts }),
  });
}

const Ok = z.object({ ok: z.literal(true) });
const Approved = z.object({ hostId: z.string(), name: z.string() });

export const usePairings = () =>
  useQuery({ queryKey: keys.pairings, queryFn: ({ signal }) => api("/api/pairings", PairingList, { signal }) });
export const useUnmonitored = () =>
  useQuery({
    queryKey: keys.unmonitored,
    queryFn: ({ signal }) => api("/api/discovery/unmonitored", UnmonitoredList, { signal }),
  });

export function useApprovePairing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, roles, executor }: { id: string; roles: z.infer<typeof HostRole>[]; executor?: boolean }) =>
      api(`/api/pairings/${encodeURIComponent(id)}/approve`, Approved, {
        method: "POST",
        body: executor === undefined ? { roles } : { roles, executor },
      }),
    onSettled: () => {
      for (const k of [keys.pairings, keys.hosts, keys.overview, keys.unmonitored])
        void qc.invalidateQueries({ queryKey: k });
    },
  });
}
export function useRejectPairing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api(`/api/pairings/${encodeURIComponent(id)}/reject`, Ok, { method: "POST", body: {} }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.pairings });
      void qc.invalidateQueries({ queryKey: keys.overview });
    },
  });
}
export function useDismissUnmonitored() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (key: string) =>
      api(`/api/discovery/unmonitored/${encodeURIComponent(key)}/dismiss`, Ok, { method: "POST", body: {} }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.unmonitored }),
  });
}

export const useIgnoredVolumes = () =>
  useQuery({
    queryKey: keys.ignoredVolumes,
    queryFn: ({ signal }) => api("/api/storage/ignored", IgnoredVolumes, { signal }),
  });
export function useSetVolumeIgnored() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { key: string; ignored: boolean }) =>
      api("/api/storage/ignored", IgnoredVolumes, { method: "POST", body }),
    onSuccess: (data) => {
      qc.setQueryData(keys.ignoredVolumes, data);
      // Ignored disks leave host summaries, details, alerts and the overview.
      for (const queryKey of [keys.hosts, ["host"], keys.overview]) void qc.invalidateQueries({ queryKey });
    },
  });
}

export type PodLogParams = { namespace: string; pod: string; container: string; tail: number; previous: boolean };
export const usePodLogs = (p: PodLogParams | null) =>
  useQuery({
    queryKey: ["pod-logs", p],
    enabled: p !== null,
    queryFn: ({ signal }) =>
      api(
        `/api/cluster/logs?${new URLSearchParams({
          namespace: p?.namespace ?? "",
          pod: p?.pod ?? "",
          ...(p?.container ? { container: p.container } : {}),
          tail: String(p?.tail ?? 300),
          previous: String(p?.previous ?? false),
        })}`,
        PodLogs,
        { signal },
      ),
    retry: false,
  });

type UsageParams = { range: string; groupBy: string; metric: string };
export const useUsage = (p: UsageParams) =>
  useQuery({
    queryKey: ["usage", p.range, p.groupBy, p.metric],
    queryFn: ({ signal }) => api(`/api/usage?${new URLSearchParams(p)}`, UsageResponse, { signal }),
    placeholderData: keepPreviousData,
  });
export const useWhatsGoingOn = () =>
  useQuery({
    queryKey: ["activity", "now"],
    queryFn: ({ signal }) => api("/api/activity/now", WhatsGoingOn, { signal }),
    // A machine that goes silent sends no event.
    refetchInterval: 60_000,
  });
export const useActivity = () =>
  useQuery({ queryKey: ["activity"], queryFn: ({ signal }) => api("/api/activity/recent", ActivityList, { signal }) });

// Edit a host's roles and executor flag. The executor flag only makes sense on a Proxmox host, so callers send it only then.
export function usePatchHost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: { id: string; roles?: z.infer<typeof HostRole>[]; executor?: boolean }) =>
      api(`/api/hosts/${encodeURIComponent(id)}`, z.json(), { method: "PATCH", body }),
    onSuccess: (_r, v) => {
      void qc.invalidateQueries({ queryKey: keys.hosts });
      void qc.invalidateQueries({ queryKey: keys.host(v.id) });
    },
  });
}

export const useProjectActivity = (days: number) =>
  useQuery({
    queryKey: ["project-activity", days],
    queryFn: ({ signal }) => api(`/api/projects/activity?days=${days}`, ProjectActivity, { signal }),
    staleTime: 5 * 60_000,
  });

export const useAlerts = () =>
  useQuery({
    queryKey: keys.alerts,
    queryFn: ({ signal }) => api("/api/alerts", AlertsStatus, { signal }),
    // The hub checks every minute; keep "Last check" and errors current while Settings is open.
    refetchInterval: 60_000,
  });

export function useSendTestAlert() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api("/api/alerts/test", AlertsStatus, { method: "POST" }),
    onSuccess: (s) => qc.setQueryData(keys.alerts, s),
  });
}

export const useHomelab = () =>
  useQuery({ queryKey: keys.homelab, queryFn: ({ signal }) => api("/api/homelab", HomelabView, { signal }) });

export const usePiUpdates = () =>
  useQuery({
    queryKey: keys.piUpdates,
    queryFn: ({ signal }) => api("/api/cluster/updates", PiUpdateList, { signal }),
  });
export function useCancelPiUpdate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (hostId: string) =>
      api(`/api/cluster/updates/${encodeURIComponent(hostId)}/cancel`, PiUpdateList, { method: "POST" }),
    onSuccess: (list) => qc.setQueryData(keys.piUpdates, list),
    // It may have just started: show what is true now.
    onError: () => void qc.invalidateQueries({ queryKey: keys.piUpdates }),
  });
}

// Every homelab write answers with the whole view.
function useHomelabWrite<V>(send: (v: V) => Promise<z.infer<typeof HomelabView>>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: (view) => {
      qc.setQueryData(keys.homelab, view);
      void qc.invalidateQueries({ queryKey: keys.overview });
    },
  });
}
export const useAcknowledgeFinding = () =>
  useHomelabWrite((body: z.infer<typeof AcknowledgeRequest>) =>
    api("/api/homelab/findings", HomelabView, { method: "POST", body }),
  );
export const useSaveWakeDevice = () =>
  useHomelabWrite((body: z.infer<typeof WakeDeviceInput>) =>
    api("/api/homelab/devices", HomelabView, { method: "POST", body }),
  );
export const useDeleteWakeDevice = () =>
  useHomelabWrite((id: string) =>
    api(`/api/homelab/devices/${encodeURIComponent(id)}`, HomelabView, { method: "DELETE" }),
  );
