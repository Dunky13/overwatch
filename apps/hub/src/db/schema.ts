import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// Timestamps are stored as epoch milliseconds.
const ts = (name: string) => integer(name, { mode: "timestamp_ms" });

// ---- Better Auth tables (shape required by its drizzle adapter) ----
export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const session = sqliteTable("session", {
  id: text("id").primaryKey(),
  expiresAt: ts("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

export const account = sqliteTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: ts("access_token_expires_at"),
  refreshTokenExpiresAt: ts("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: ts("expires_at").notNull(),
  createdAt: ts("created_at"),
  updatedAt: ts("updated_at"),
});

// ---- Overwatch ----
export const hosts = sqliteTable("hosts", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  roles: text("roles").notNull(), // JSON array, Zod-parsed on read
  executor: integer("executor", { mode: "boolean" }).notNull().default(false),
  createdAt: ts("created_at").notNull(),
  lastSeenAt: ts("last_seen_at"),
  // One-shot "update now": version the host ran when requested; cleared once it reports another version.
  updateRequestedFrom: text("update_requested_from"),
  updateRequestedAt: ts("update_requested_at"),
});

export const pairings = sqliteTable(
  "pairings",
  {
    id: text("id").primaryKey(),
    secretHash: text("secret_hash").notNull(), // hex SHA-256 of the daemon's secret
    code: text("code").notNull(),
    hostInfo: text("host_info").notNull(), // JSON HostInfo as sent by the daemon
    sourceIp: text("source_ip").notNull(),
    status: text("status").notNull(), // pending | approved | rejected | delivered
    roles: text("roles"), // JSON roles chosen at approval
    hostId: text("host_id"),
    createdAt: ts("created_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [index("pairings_ip_idx").on(t.sourceIp, t.createdAt)],
);

export const dismissedDiscoveries = sqliteTable("dismissed_discoveries", {
  key: text("key").primaryKey(),
  dismissedAt: ts("dismissed_at").notNull(),
});

/** Volumes hidden from storage totals, alerts and metrics; keyed by `volumeKey`. */
export const ignoredVolumes = sqliteTable("ignored_volumes", {
  key: text("key").primaryKey(),
  ignoredAt: ts("ignored_at").notNull(),
});

/** Phone-alert bookkeeping per Attention item id: what was sent, and when the item went away. */
export const alertState = sqliteTable("alert_state", {
  itemId: text("item_id").primaryKey(),
  severity: text("severity", { enum: ["critical", "warn", "info"] }).notNull(),
  firstSeenAt: ts("first_seen_at").notNull(),
  lastSeenAt: ts("last_seen_at").notNull(),
  notifiedAt: ts("notified_at"),
  // Severity of the last notification; a later escalation alerts again.
  notifiedSeverity: text("notified_severity", { enum: ["critical", "warn", "info"] }),
  clearedAt: ts("cleared_at"),
});

export const hostTokens = sqliteTable(
  "host_tokens",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id")
      .notNull()
      .references(() => hosts.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(), // hex SHA-256 of the random 32-byte token
    createdAt: ts("created_at").notNull(),
    revokedAt: ts("revoked_at"),
    lastUsedAt: ts("last_used_at"),
  },
  (t) => [uniqueIndex("host_tokens_hash_idx").on(t.tokenHash)],
);

// Latest value per host + section ("host", "system", "projects", ...).
export const daemonSections = sqliteTable(
  "daemon_sections",
  {
    hostId: text("host_id")
      .notNull()
      .references(() => hosts.id, { onDelete: "cascade" }),
    section: text("section").notNull(),
    data: text("data").notNull(), // JSON, Zod-parsed on read
    reportedAt: ts("reported_at").notNull(),
    receivedAt: ts("received_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.hostId, t.section] })],
);

// Daily token usage per host/source/model/project; the daemon resends a rolling window, the hub keeps history.
export const llmUsageDaily = sqliteTable(
  "llm_usage_daily",
  {
    hostId: text("host_id")
      .notNull()
      .references(() => hosts.id, { onDelete: "cascade" }),
    date: text("date").notNull(), // host-local YYYY-MM-DD
    source: text("source").notNull(),
    model: text("model").notNull(),
    project: text("project").notNull().default(""), // "" = unknown
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    cacheReadTokens: integer("cache_read_tokens").notNull(),
    cacheWriteTokens: integer("cache_write_tokens").notNull(),
    sessions: integer("sessions").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.hostId, t.date, t.source, t.model, t.project] }),
    index("llm_usage_date_idx").on(t.date),
  ],
);

// Skill invocations per host-local day (from the daemon's llmUsage.skills), replaced per report.
export const skillUsageDaily = sqliteTable(
  "skill_usage_daily",
  {
    hostId: text("host_id")
      .notNull()
      .references(() => hosts.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    skill: text("skill").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.hostId, t.date, t.skill] })],
);

// Commits per project per day (from the daemon's `commitsByDay`), for the activity heatmap.
export const projectCommitDays = sqliteTable(
  "project_commit_days",
  {
    hostId: text("host_id")
      .notNull()
      .references(() => hosts.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    date: text("date").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.hostId, t.path, t.date] }), index("project_commit_days_date_idx").on(t.date)],
);

export const metricSamples = sqliteTable(
  "metric_samples",
  {
    series: text("series").notNull(),
    scope: text("scope").notNull(), // host id, vmid, repo, interface, ...
    ts: integer("ts").notNull(), // epoch ms
    value: real("value").notNull(),
    // 0 until folded into a 5-minute rollup (late/backdated samples are picked up by the next rollup run).
    rolled: integer("rolled").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.series, t.scope, t.ts] }), index("metric_samples_rolled_idx").on(t.rolled)],
);

export const metricRollups = sqliteTable(
  "metric_rollups",
  {
    series: text("series").notNull(),
    scope: text("scope").notNull(),
    bucket: integer("bucket").notNull(), // epoch ms, start of a 5-minute bucket
    avg: real("avg").notNull(),
    min: real("min").notNull(),
    max: real("max").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.series, t.scope, t.bucket] })],
);

export const integrationSnapshots = sqliteTable("integration_snapshots", {
  id: text("id").primaryKey(),
  status: text("status").notNull(), // ok | error | not-configured
  data: text("data"), // JSON of the last good snapshot
  lastPollAt: ts("last_poll_at"),
  lastError: text("last_error"),
  reason: text("reason"),
});

export const executorJobs = sqliteTable(
  "executor_jobs",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id")
      .notNull()
      .references(() => hosts.id, { onDelete: "cascade" }),
    planId: text("plan_id"),
    spec: text("spec").notNull(), // JSON ExecutorJob["spec"]
    // spec.kind, so the community-scripts executor is only ever handed its own kind of job.
    kind: text("kind").notNull().default("community-script.install"),
    status: text("status").notNull(), // queued | assigned | running | succeeded | failed
    createdAt: ts("created_at").notNull(),
    assignedAt: ts("assigned_at"),
    finishedAt: ts("finished_at"),
    exitCode: integer("exit_code"),
    logTail: text("log_tail").notNull().default(""),
  },
  (t) => [index("executor_jobs_host_status_idx").on(t.hostId, t.status)],
);

export const actionPlans = sqliteTable("action_plans", {
  id: text("id").primaryKey(),
  actionId: text("action_id").notNull(),
  title: text("title").notNull(),
  input: text("input").notNull(),
  steps: text("steps").notNull(),
  confirm: text("confirm").notNull(),
  reclaim: text("reclaim"),
  warnings: text("warnings").notNull(),
  status: text("status").notNull(), // planned | executing | succeeded | failed
  execution: text("execution"),
  createdAt: ts("created_at").notNull(),
  expiresAt: ts("expires_at").notNull(),
});

export const auditLog = sqliteTable("audit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  at: ts("at").notNull(),
  actor: text("actor").notNull(),
  kind: text("kind").notNull(), // plan | execute | enrol | ... (see AuditEntry)
  planId: text("plan_id"),
  dryRun: integer("dry_run", { mode: "boolean" }),
  summary: text("summary").notNull(),
  payload: text("payload").notNull(),
});

// Recent scans; the bytes live in <state dir>/scans/<id>.<ext>.
export const scans = sqliteTable("scans", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  mime: text("mime").notNull(),
  bytes: integer("bytes").notNull(),
  pages: integer("pages").notNull(),
  summary: text("summary").notNull(),
  createdAt: ts("created_at").notNull(),
});

/** One model request per row, from the daemons' transcript parsing: metadata only, never prompt or response text. */
export const llmTraces = sqliteTable(
  "llm_traces",
  {
    hostId: text("host_id").notNull(),
    id: text("id").notNull(),
    at: ts("at").notNull(),
    source: text("source", { enum: ["claude", "codex"] }).notNull(),
    session: text("session").notNull(),
    project: text("project"),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    cacheReadTokens: integer("cache_read_tokens").notNull(),
    cacheWriteTokens: integer("cache_write_tokens").notNull(),
    tools: text("tools").notNull(), // JSON array of tool names, Zod-parsed on read
  },
  (t) => [
    primaryKey({ columns: [t.hostId, t.id] }),
    index("llm_traces_at_idx").on(t.at),
    // Per-host capture stats and host-filtered pages.
    index("llm_traces_host_at_idx").on(t.hostId, t.at),
  ],
);

/** Per host: how the trace pipeline is doing (last batch, what the daemon had to drop). */
export const llmTraceHosts = sqliteTable("llm_trace_hosts", {
  hostId: text("host_id").primaryKey(),
  lastReportAt: ts("last_report_at").notNull(),
  lastBatch: integer("last_batch").notNull(),
  // The daemon's dropped count since it started, as last reported, and the running total across its restarts.
  lastDropped: integer("last_dropped").notNull(),
  droppedTotal: integer("dropped_total").notNull(),
  // The daemon run lastDropped belongs to: a new run counts from zero again.
  lastRun: text("last_run"),
});

// Devices the owner wakes with Wake-on-LAN.
export const wakeDevices = sqliteTable("wake_devices", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  mac: text("mac").notNull().unique(), // lower case, colon separated
  ip: text("ip").notNull(),
  createdAt: ts("created_at").notNull(),
});

// Security findings the owner marked as intended.
export const acknowledgedFindings = sqliteTable("acknowledged_findings", {
  key: text("key").primaryKey(),
  acknowledgedAt: ts("acknowledged_at").notNull(),
});

// Latest GitHub release of each app running in a guest; a null version means the last check found none.
export const appReleases = sqliteTable("app_releases", {
  repo: text("repo").primaryKey(), // owner/name
  version: text("version"),
  url: text("url"),
  checkedAt: ts("checked_at").notNull(),
});

// Caddy routes Overwatch switched off because their container stopped; they go on again when it runs.
export const heldRoutes = sqliteTable("held_routes", {
  uuid: text("uuid").primaryKey(), // the Caddy handler
  vmid: integer("vmid").notNull(),
  name: text("name").notNull(), // another container may take over the ID
  // switching: written before the switch, so a restart in between leaves a trace. off: switched off by Overwatch.
  // owner: switched on by hand since, so what happens to it next is no longer Overwatch's to undo.
  state: text("state", { enum: ["switching", "off", "owner"] }).notNull(),
});
