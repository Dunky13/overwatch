# Extending Overwatch

## Daemon collector

A collector is one file in `daemon/src/collectors/` plus one line in the registry. No config struct,
no scheduler and no report code changes: the runner schedules it, wraps its output in the
`{ ok: true, ... }` / `{ ok: false, error }` section form, adds it to `host.collectors`, and the hub stores
unknown sections as generic sections (readable on the host page) until you promote them.

1. **Write the collector.** Return a `Serialize` value; `None` means "tool not installed, omit the
   section", `Some(Err(msg))` means "ran and failed". Run external tools only with `util::find_bin` +
   `util::run_cmd` (explicit args, 10 s timeout, never a shell). Use camelCase serde names.

   ```rust
   // daemon/src/collectors/uptime_file.rs
   use super::Collected;
   use serde::Serialize;

   #[derive(Serialize)]
   #[serde(rename_all = "camelCase")]
   pub struct UptimeFileSample {
       first_line: String,
   }

   pub fn collect() -> Collected<UptimeFileSample> {
       let path = std::path::Path::new("/proc/uptime");
       if !path.exists() {
           return None; // not Linux: section omitted
       }
       Some(std::fs::read_to_string(path).map_err(|e| e.to_string()).map(|s| UptimeFileSample {
           first_line: s.lines().next().unwrap_or("").to_string(),
       }))
   }
   ```

2. **Register it** in `daemon/src/collectors/mod.rs`: add `pub mod uptime_file;` and one registry line
   (report key in camelCase, default interval in seconds):

   ```rust
   c("uptimeFile", 60, |_| lift(uptime_file::collect())),
   ```

   Closures get a `Ctx` (`x.cfg` for config, `x.sys` for the shared sysinfo state) when they need it.
   Collectors needing a trait impl of their own can implement `Collector` directly (`available(cfg)` lets one opt out
   under some config, as `executorCatalog` does when the executor is disabled).

3. **Interval is configurable for free**: `[intervals]` is a name → seconds map, so
   `uptime_file = 120` (snake_case of the key) works immediately; `0` disables the collector.
   Unknown names in `[intervals]` fail config validation.

4. **Add a unit test** next to the parser (fixtures, no live tools), then
   `cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test`.

5. **Check the contract**: `overwatchd once --print` must still parse with `DaemonReport` (the generic
   section appears under its key). To get a typed view later, add a Zod schema in
   `packages/protocol/src/daemon.ts` and a component in `apps/web`; until then the generic section view shows it.

6. **Ship it**: bump `version` in `daemon/Cargo.toml`, tag `daemon-vX.Y.Z`; hosts pick the signed release
   up through self-update (see spec section 5). Protocol rules: within `protocol: 1` only add optional
   sections and optional fields.

## Promoting a generic section

Until a section has a dedicated schema, the hub stores it as a **generic section** (any unknown top-level
report key whose name matches `^[a-z][a-zA-Z0-9]{1,40}$`, a JSON object up to 256 KiB, at most 16 per
report; violations are skipped with a log line and never fail the report). It appears in
`GET /api/hosts/:id` as `genericSections: [{ name, data, reportedAt }]`, and the web renders it as a
key/value tree. To promote one:

1. **Protocol.** Add the Zod schema to `packages/protocol/src/daemon.ts` (use the `section({...})` helper so
   it gets the `ok`/`error` union) and an optional field with the same name on `DaemonReport`. Optional only:
   within `protocol: 1` changes are additive.
2. **Hub.** Add the name to `parts` in `apps/hub/src/integrations/daemons/ingest.ts` and a loader to
   `allSections` in `hosts.ts`. Names in `DaemonReport.shape` are automatically no longer treated as generic.
   Expose it through `HostDetail` in `packages/protocol/src/api.ts` (additive) and derive metrics in
   `deriveMetrics` if useful. Previously stored generic data of the same name keeps being read through the
   new schema, so check it parses (or let the section show `ok: false` until the daemon reports again).
3. **Web.** Add a component under `apps/web` that reads the typed field; remove nothing from the generic
   tree view.
4. Run `pnpm --filter @overwatch/protocol export-schema` to refresh the JSON Schema and `pnpm check`.

## Hub integration

One folder in `apps/hub/src/integrations/<id>/` and one line in `integrations/registry.ts`. The module
declares its config check, a poll that returns a typed snapshot, optional metrics and an optional write
client. Missing config must return `{ ok: false, reason }`; it never crashes the hub.

1. Add the snapshot schema to `IntegrationSnapshot` (and the id to `IntegrationIdParam`) in
   `packages/protocol/src/api.ts`.
2. Add env vars to `apps/hub/src/env.ts` (optional, grouped so a partial config is reported) and to
   `deploy/hub.env.example` (a test fails if a variable is undocumented).
3. Create the module (every external response goes through a Zod schema; use `createHttpClient`, which also
   handles CA files; never disable TLS verification):

   ```ts
   // apps/hub/src/integrations/uptimekuma/index.ts
   import { z } from "zod";
   import { createHttpClient } from "../../http.ts";
   import { defineIntegration } from "../define.ts";

   const Monitors = z.object({ monitors: z.array(z.object({ name: z.string(), up: z.boolean() })) });

   export const uptimekuma = defineIntegration({
     id: "uptimekuma",
     name: "Uptime Kuma",
     pollIntervalSec: 60,
     configure({ env, fetch }) {
       const c = env.uptimekuma;
       if (!c) return { ok: false, reason: "UPTIMEKUMA_URL, UPTIMEKUMA_TOKEN not set" };
       return { ok: true, client: createHttpClient({ baseUrl: c.url, headers: () => ({ authorization: `Bearer ${c.token}` }), fetch }) };
     },
     poll: (client) => client.get("/api/monitors", Monitors),
     metrics: (d, ctx) => [{ series: "uptime.down", scope: "kuma", ts: ctx.now().getTime(), value: d.monitors.filter((m) => !m.up).length }],
   });
   ```

4. Register it: `export const INTEGRATIONS = [..., uptimekuma]` in `integrations/registry.ts`.
5. Optional: attention rules live in `apps/hub/src/attention.ts` (pure functions over stored snapshots).
6. Add a test with the `fakeFetch` helper in `apps/hub/test/helpers.ts`.

## Write action

Writes follow plan, confirm, execute, and are dry-run by default (`OVERWATCH_DRY_RUN`). An action is one
file in `apps/hub/src/actions/` plus one line in `actions/registry.ts`:

```ts
export const myAction = defineAction({
  id: "thing.do",                      // [a-z0-9.-]
  name: "Do the thing",
  description: "...",
  integration: "proxmox",              // which integration it needs
  input: z.object({ ... }),            // validated; JSON Schema is exposed on GET /api/actions
  unavailable: (ctx) => notConfigured(ctx, "proxmox"),
  async plan(input, ctx) {             // read-only: may GET to look things up, must not write
    return { title, confirm: "text the owner must type", reclaim: null, warnings: [], steps: [...] };
  },
});
```

- **Steps** are persisted verbatim: `{ id, description, request }` where `request` is either
  `{ kind: "http", target: "proxmox"|"opnsense"|"tailscale"|"k8s", method, path, query, body }` or
  `{ kind: "executor", spec }` (a closed job kind from `ExecutorJob.spec` in the protocol). A body string
  `"$ref:<stepId>.<field>"` is replaced by that field of an earlier step's response at execution time.
- **Execute** (`POST /api/actions/plans/:planId/execute`) requires `confirmation` equal to the plan's
  `confirm` (and `reclaimConfirmation` when the plan has a `reclaim`). The owner types it, except for `device.wake` and a
  `proxmox.power` start or reboot, where the web sends it after one tap (ADR 0001, decision 9). With dry-run on, every step returns
  `would-send` and nothing is sent or enqueued. Live, steps run in order, the first failure stops the run
  and the remaining steps are `skipped`; only `guest.update` steps run side by side and do not stop each other. A plan executes live at most once and expires after 30 minutes.
- Each plan and execution writes an `audit_log` row. Add tests that cover the plan shape, the zero-call
  dry-run and the failure path (see `apps/hub/test/actions.test.ts`).
- A new write target needs a client in the integration (`http: (client) => client`) and an entry in
  `targetToRuntime` in `apps/hub/src/app.ts`.
