# Overwatch: MVP spec

Goal: one place that answers **"what is going on, where?"** across hosts, homelab, projects and
agents. Desktop and mobile browsers. Architecture and locked decisions: [ADR 0001](adr/0001-architecture.md).
Contract: [`packages/protocol`](../packages/protocol/src).

## Layout

```
apps/hub/            Fastify API + integrations + SQLite (Drizzle) + serves apps/web build
apps/web/            React 19 + Vite SPA, mobile-first
packages/protocol/   Zod contracts shared by hub and web; JSON Schema exported for the daemon
daemon/              Rust `overwatchd`
deploy/              systemd units (hub + daemon), launchd plist, install scripts (no Docker)
```

## 1. Daemon (`overwatchd`)

Config: `~/.config/overwatch/daemon.toml` (macOS and user installs) or `/etc/overwatch/daemon.toml`
(Linux system installs). Fail fast on an invalid config. A missing hub URL or token is not an error:
`run` then discovers and pairs (section 6).

```toml
hub_url = "https://overwatch.example.net"
token_file = "~/.config/overwatch/token"      # 0600, contains the per-host bearer token
roles = ["workstation"]                        # workstation | server | pve | pi | k3s

[intervals]                                    # seconds
system = 15
projects = 300
agent_queue = 20
llm_threads = 60
skills = 600
agent_config = 600
terminals = 30
tailscale = 60
containers = 60

[agent_config]                                 # files fingerprinted for config drift
paths = ["~/.claude/*.md", "~/.claude/agents", "~/.claude/commands", "~/.codex/*.md", "~/.codex/agents", "~/.agents/*.md"]

[projects]
roots = ["~/code", "~/.t3/worktrees", "~/projects", "~/src"]
max_depth = 4
ignore = ["node_modules", "target", ".venv", "vendor", "dist", "build", ".cache"]

[executor]                                     # PVE host only
enabled = false
scripts_dir = "/usr/local/community-scripts"   # local mirror; job app → {scripts_dir}/ct/{app}.sh
```

Behaviour:

- One process with one main thread (a min-heap timer loop over collectors) and a small bounded helper pool
  for git scans (`[projects] git_threads`, default `min(4, cores / 2)`, so 2 on a Pi 4). Each tick builds a
  `DaemonReport` with only the sections that were due, and POSTs it (gzip) to
  `{hub_url}/api/daemon/v1/report`. On failure: exponential backoff to 5 min, keep only the
  latest sample per section (no unbounded buffering).
- Target footprint: idle RSS **< 10 MB**, average CPU **< 0.5 %** of one core on a Pi 4.
  Measure and record the result in the PR.
- Collectors detect their tool; a missing tool means the section is **omitted**, a failure means
  `{ ok: false, error }`. External commands run with a timeout (10 s) and are never run through a shell.
- **system**: `sysinfo` crate. Pi extras: `/proc/device-tree/model`, `vcgencmd get_throttled`. GPUs without root:
  macOS `ioreg -c IOAccelerator` (utilisation, in-use memory; no VRAM total or temperature on Apple Silicon), Linux
  `nvidia-smi` (index, utilisation, memory, temperature); a failing tool sets `gpuError`, no tool omits `gpus`. Disks skip
  pseudo filesystems, and mounts of one filesystem (bind mounts, APFS volumes in one container) collapse to
  the shortest mount.
- **projects**: walk `roots` to `max_depth`. A directory is a project when it has `.git` or a
  stack marker (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, `requirements.txt`,
  `Gemfile`, `composer.json`, `flake.nix`, `Dockerfile`, `compose.yaml`, `docker-compose.yml`,
  `*.tf`, `Makefile`, `CLAUDE.md`, `AGENTS.md`). Don't descend into a git project (but report its
  worktrees). Git facts come from the `git` CLI (`status --porcelain=v2 --branch`, `for-each-ref`,
  `stash list`, `worktree list --porcelain`, `describe --tags --abbrev=0`). Plain (non-git)
  projects are first-class: this is how uncommitted and unsorted work is found. Every checkout reports
  `mainWorktree` (git lists it first), so the hub counts a repository's shared log once and the web
  nests worktrees under their repository.
- **agentQueue**: `agent-heavy status --json` when `~/.local/bin/agent-heavy` or PATH has it. Besides the job
  fields it passes through `kind` (`command` or `lease`; a lease holds a lane slot without a process),
  `canReorder`, `queuePosition` (numbered across all lanes, not per lane) and `priority` per job, and the
  top-level `lanes` (name, label, concurrency, running, held, waiting). Lanes: `default` (agent jobs),
  `coderabbit` and `qa` (concurrency 1, leases). `canMove` reports whether the installed agent-heavy has `move`
  (the daemon probes `agent-heavy move --help`: exit 0 yes, exit 2 on older builds). All of these are absent
  from daemons up to 0.1.1 or an agent-heavy without these fields, and parse as optional; the Queue page then
  shows no lanes or a disabled Reorder. States follow agent-heavy's own buckets: `running`, `paused` and `held`
  occupy a slot, `done`, `released`, `expired` and `dropped` are finished, and any other state (`queued`,
  `stashed`) waits. A finished lease shows agent-heavy's `phase` as its state, for example "Dropped (owner exited)".
  Empty strings (a lease's `project`) are dropped. The overview and metric job counts, and the sentence above
  the jobs under Agents, cover command jobs only, not leases. The
  daemon keeps every unfinished job and the newest 100 finished ones.
  - **Reorder** (owner decision 2026-12-16): the `queue.reorder` action (`{ host, lane, order }`, `order` = the
    waiting, `canReorder` entries of that lane in the desired order, 2 to 100 unique ids; entries newer than
    all of them, which arrive after planning, are allowed and left where agent-heavy put them) is planned against the
    host's latest agentQueue section and refused (409) when that host's agent-heavy cannot `move` or an older
    waiting entry is missing from `order` (the queue changed: reload and reorder again; a duplicate id is a 422). It is confirmed by typing the lane name,
    audited and subject to the dry-run gate; the step description lists the entries in their new order. Its
    single step is a `queue-order` job that rides on the report response like `skill-settings`. The hub
    re-checks the job before handing it out, against the agentQueue section of that report when it carries one
    (else the stored one), and fails it if the queue changed or agent-heavy can no longer `move`. The daemon validates it (positive unique ids, 2 to 100, lane `^[a-z][a-z0-9-]{0,31}$`),
    then runs via argv `agent-heavy next order[0]` (so nothing ahead of it can start mid-chain) followed by
    `agent-heavy move order[i] --after order[i-1]`, stopping at the first failure, and reports "failed after i
    of n moves; reload the queue and apply the order again" (exit 2 adds a too-old hint, exit 125 a
    queue-refused hint). It then posts the result and re-reports the queue. Running jobs and held leases are
    never moved; entries that arrive after planning are not touched, and they join by agent-heavy's priority-then-ID rule, so they can land among the reordered entries rather than at the end (the plan warns about this). A malformed job with a
    usable id gets a failed result instead of a timeout.
- **llmThreads**: T3 Code: read-only open of `~/.t3/userdata/statev2.sqlite`
  (`orchestration_v2_projection_threads`: thread_id, project_id, title, default_provider,
  created_at, updated_at, archived_at, deleted_at). Running = `t3` process present. Claude Code:
  `~/.claude/projects/*/*.jsonl` (id = file stem, updatedAt = mtime, project = decoded dir name,
  title = first user message, truncated to 120 chars, read from the head of the file only).
  Codex: `~/.codex/sessions/**/*.jsonl` similarly.
  **Timeline** (`llmThreads.timeline`): T3 Code threads updated in the last 7 days, their turns from
  `orchestration_v2_projection_provider_turns` (thread index; start, completion, status) merged into spans when less
  than 10 minutes apart, each with its turn count and worst status. One lane per thread the owner started (T3
  lineage `relationshipToParent` null or `fork`, forks flagged), at most 150 lanes that ran; every subagent's turns
  merge into a `subagents {count, spans}` row on its nearest owner thread up the parent chain. An open turn runs to
  now only while its thread was updated in the last 2 hours, otherwise it ends at that update as `stopped`. Unreadable
  turn rows are counted in `skippedTurns`. Shown as the Dev page's agent timeline.
- **security** (owner request 2026-12-23; hourly, from 0.1.6): the repeatable part of the manual homelab audits, as a closed list
  of read-only checks (`daemon/src/collectors/security.rs`). Each result is `ok`, `bad` with what was found, or `unknown`
  with why; a check that does not apply is left out. Only file names, settings and dates leave the host, never a key,
  token or file content. In the owner's home: SSH keys without a passphrase, a stored Kubernetes login, plain S3 or AWS keys,
  rights of the GitHub CLI token (`gh auth status`, which asks GitHub), agents that skip the permission question,
  credential folders no deny rule covers. On Linux: SSH password and root login (first value wins, `Include` followed, `Match` blocks not; root counts only while passwords work),
  no package change for 45 days, a newer installed kernel, login-free services on every address, a k3s kubeconfig everyone can read.
  The hub adds what it means and how to fix it (`apps/hub/src/hostSecurity.ts`) and shows it with the other notices, so
  "This is intended" works per machine; machines and checks without an answer are listed as not checked. Not covered:
  release pipelines, forge and firewall settings, cluster rights, containers' own services.
- **agentConfig** (owner decision 2026-12-18, "content fingerprint"): `path`, `sha256`, `size` and `modifiedAt`
  of the files in `[agent_config] paths`, sorted by path with a `~/` prefix; **no file content ever leaves the
  host**. An entry is a file, a directory (recursive, depth 4; dot-files and dot-directories are skipped) or a
  last-segment `*.ext` pattern (top-level files with that suffix, no recursion). Entries must be inside the home
  folder: anything else is an invalid config and fails at load, so no absolute path is ever reported. Regular files
  only. Symlinked files are followed, and so is a symlinked configured entry (stow-managed folders); symlinked
  directories below an entry are not. Files over 1 MiB are skipped and at most 500 files are listed (`truncated`;
  the walk stops at the cap). Files are streamed through the hasher. A file that cannot be read is listed with
  `sha256: null`; an unreadable folder below an entry marks the list `truncated`. Missing entries are not errors. While the collector runs the section is always sent, with `files: []`
  when nothing exists (ingest keeps a stored section a report omits, which would go stale); it is omitted only when the
  collector is disabled. `~/.claude/settings.json` is deliberately not listed: it holds per-machine values. Skill names
  are compared from the `skills` section, not hashed again.
- **skills**: `SKILL.md` frontmatter (`name`, `description`) under `~/.claude/skills`,
  `~/.agents/skills`, `~/.codex/skills`, and `<installPath>/skills` of each plugin in
  `~/.claude/plugins/installed_plugins.json` (marketplace checkouts, old cached versions and other tools'
  packaging such as `.openclaw/skills` are not loaded by Claude, so they are not skills). Resolve symlinks
  into `realPath`. The web shows each name once per host with all its locations; a duplicate is one name
  in more than one real folder on the same host.
  - **State** (owner decision 2026-12-14): `~/.claude/skills` skills report their Claude Code
    `skillOverrides` value (`on`, `name-only`, `user-invocable-only`, `off`), plugin skills their plugin id
    and `enabledPlugins` value. The `skills.set-state` action (plan → confirm, audited, dry-run gate) queues a
    `skill-settings` job for that host; it rides on the report response (no executor needed, never handed to
    the community-scripts executor), and the daemon edits only those two keys of `~/.claude/settings.json`
    (key order kept, atomic write, previous file kept as `settings.json.overwatch-bak`), then posts the result.
  - **Usage**: the llmUsage transcript pass also counts Claude Code `Skill` tool calls and `/name` commands
    per local day (`llmUsage.skills`, deduped by tool-use id / message uuid). The hub stores them per host
    (`skill_usage_daily`, window replaced per report) and the web shows uses in 30 days, last use, an
    "unused" filter and sort by use. Codex has no equivalent signal.
  - **Traces** (`llmUsage.traces`): one metadata record per model request from the same pass, within the last
    24 h (time, session, project, model, tokens, tool names; never prompt or response text). Claude Code writes
    one line per content block, so tool calls on later lines of a response join its record (once per tool-use id);
    Codex records carry no tools. Ids are the first 8 bytes of SHA-256 over the message and request ids (Codex:
    session, time, counters). Fields are clamped to the protocol limits. An outbox (20,000 records, 1,000 per
    report) is cleared only once the hub accepted the report that carried them; `traces` is always sent, even
    empty, and `tracesDropped` counts cap evictions in this daemon run (`tracesRun`, its start time). Each file
    keeps its latest response so later blocks join it across scans. The hub ignores known ids except to take a
    longer tool list.
- **terminals**: rex (`rex whoami --json`, then session listing per `rex --help`) and herdr
  (`herdr agent list`, socket API only works while its TUI runs: not running = `running: false`).
- **tailscale**: `tailscale status --json`.
- **containers**: `docker ps --format '{{json .}}'` (or podman).
- **guestUpdates** (executor hosts, hourly, in the background): for each running LXC, the packages waiting
  according to the container's own package lists (`apt list --upgradable`, `apk version`), how many are security updates,
  the age of those lists, whether a restart is needed, and the community-scripts app with its installed version.
  Read-only: it never refreshes the lists, so an old list can hide updates, and the web says so after 14 days.
- **executor** (only if enabled): every 10 s, `GET /api/daemon/v1/jobs/next`; one job at a time. `ExecutorJobResult`
  updates go to `POST /api/daemon/v1/jobs/{id}/result` (log tail capped at 64 KiB). The job kinds are a closed set and the
  daemon validates every field again:
  - `community-script.install`: `CHOICE=1 var_ctid var_hostname var_mac var_brg var_vlan` as env, `bash
    {scripts_dir}/ct/{app}.sh`, after canonicalising the path and checking it stays inside `scripts_dir`.
  - `guest.update` `{vmid, scope: os|app}`: snapshot `overwatch-preupdate-<unix time>` (older ones are deleted
    once the update succeeded; no snapshot, no update), then the distribution's upgrade or the mirror's `update-apps.sh` (which fetches the app's script from GitHub `main`). Neither a cancel
    nor the deadline interrupts it; a single step is killed after 2 h.
- **osUpdates** (machines with the `pi` role, every 6 h, in the background): refreshes the package lists and counts what
  waits (`pending`, `security`) and names what the update removes (`removes`). `refreshError` says why the lists could not be refreshed.
  `packages` (0.1.8+) is every installed package with its version; the hub compares them between the Pis.
- **host.update** `{}` job (same machines, daemon 0.1.7+, no executor flag): polled every 60 s from the executor route. Fixed
  script in a transient systemd unit, so it survives a daemon restart: finish an interrupted `dpkg`, refresh, hold the
  kernel packages when the Pi boots from the network and refuse if one would still change, `dist-upgrade`. The unit holds a shutdown
  inhibitor. One Pi at a time across the cluster; a job for a Pi that is off waits until it is on, without a time limit. A
  Pi that asks for work while its update is open was restarted: that update counts as failed. The hub never cancels one that has
  started, not even when it restarts: until the Pi reports back or stays silent for 2 h 15 min, no other Pi starts.
- **wake** `{mac, broadcast}` job: any daemon sends one Wake-on-LAN packet; no executor needed. It rides on the report
  response like `skill-settings`.
- CLI: `overwatchd run`, `overwatchd once --print` (one full report as JSON on stdout; used by
  the contract test), `overwatchd install` (writes launchd plist / systemd unit), `overwatchd version`.
- Release builds: `opt-level="z"`, `lto`, `strip`, `panic="abort"`, `codegen-units=1`.
  Dependencies: `sysinfo`, `serde`, `serde_json`, `ureq` (rustls), `flate2`, `toml`, `rusqlite`
  (bundled, read-only), `walkdir`, `time`. No tokio.

## 2. Hub (`apps/hub`)

Env is parsed with Zod at boot; missing **required** config fails fast. Integration config is
optional per module.

| Env | Purpose |
|---|---|
| `DATABASE_PATH` | SQLite file (required) |
| `PUBLIC_URL` | Base URL (required) |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OWNER_EMAIL` | Authentik via Better Auth (required in production) |
| `BETTER_AUTH_SECRET` | required in production |
| `OVERWATCH_DEV_AUTH=1` | dev bypass; refuses to start with `NODE_ENV=production` |
| `OVERWATCH_DRY_RUN` | default `true`; only literal `false` enables live writes |
| `PROXMOX_URL`, `PROXMOX_TOKEN_ID`, `PROXMOX_TOKEN_SECRET`, `PROXMOX_NODE`, `PROXMOX_CA_FILE` | Proxmox |
| `OPNSENSE_URL`, `OPNSENSE_KEY`, `OPNSENSE_SECRET`, `OPNSENSE_CA_FILE` | OPNsense |
| `FORGES` | JSON array `[{name, kind: forgejo|github, url, tokenEnv}]` (Zod-parsed) |
| `K8S_API_URL`, `K8S_TOKEN`, `K8S_CA_FILE` | k3s |
| `TAILSCALE_TAILNET`, `TAILSCALE_OAUTH_CLIENT_ID`, `TAILSCALE_OAUTH_CLIENT_SECRET` | Tailscale API |
| `SITE_LOCAL_DNS` | `wildcard` (default: `*.example.net` wildcard DNS covers new subdomains, no record written) or `unbound` (per-app host override) |
| `SITE_CADDY_IP` | with `SITE_LOCAL_DNS=unbound`: Caddy (OPNsense) address the override points at |
| `COMMUNITY_SCRIPTS_CATALOG_URL` | optional app metadata (names, ports); the PVE mirror listing is authoritative |
| `K8S_POOL_LABEL` | node label for floor/burst placement (default `overwatch.example.net/pool`) |
| `DAEMON_RELEASE_REPO`, `DAEMON_RELEASE_FORGE`, `DAEMON_RELEASES_DIR` | daemon release mirror (section 5) |
| `CLUSTER_GITOPS_REPO`, `CLUSTER_GITOPS_TOKEN`, `CLUSTER_GITOPS_FORGE`, `CLUSTER_GITOPS_PLANS_PATH` | cluster upgrades as PRs to the GitOps repo (bot user with write on that repo only; `main` protected) |
| `OVERWATCH_MDNS`, `TRUST_PROXY`, `RELEASE_PUBKEY_FILE` | onboarding (section 6) |
| `SITE_*` | Proxmox-lane constants: `SITE_DOMAIN=example.net`, `SITE_ACCESS_LIST="LAN and VPN"`, `SITE_CADDY_SECTION=Homelab`, `SITE_VZDUMP_JOB`, and `SITE_LANES`: JSON array of `{node, vlan, bridge}`, the nodes new containers can go to (default `proxmox` a VLAN on `vmbr2`, `pve2` a VLAN on `vmbr0`) |
| `GITHUB_API_URL` | where the latest release of an installed app is looked up (default `https://api.github.com`, no token) |

TLS: never disable verification. Self-signed endpoints use a pinned CA file (`*_CA_FILE`).

### Integration module interface

```ts
interface Integration<Snapshot> {
  id: string; name: string;
  configure(env: Env): { ok: true; client: unknown } | { ok: false; reason: string };
  pollIntervalSec: number;
  poll(ctx): Promise<Snapshot>;          // Zod-validated result, stored as latest + metrics
  actions?: ActionDefinition[];          // plan(input) → Plan; execute(plan) → step results
}
```

Registry lists modules; `GET /api/integrations` returns id, name, status (`ok | error |
not-configured`), last poll, last error. Adding an integration = one folder + one registry line.

### MVP integrations

- **daemons**: ingest reports (token → host), keep latest per section, roll system samples into
  a metrics table (raw 15 s for 48 h, 5-min rollups for 90 days; pruned by a timer).
- **proxmox**: nodes (cpu, mem, uptime), VMs + LXCs (status, cpu, mem, disk, net, tags,
  uptime), storage usage, recent tasks, `cluster/nextid`.
- **opnsense**: system status/firmware updates, gateways, interface traffic, Kea leases +
  reservations, Unbound overrides, Caddy reverse proxies (domains, access lists), services.
- **forges**: per configured forge: repos with open PR/issue counts, recent Actions runs
  (status, branch, queue and start time, duration), failing default branches. Runs are read for the 12 most
  recently updated repos: Forgejo `/actions/tasks` (last 10 jobs, which exist only once a runner took them) plus
  `/actions/runs?status=waiting` (runs still queued, approval-gated ones skipped; queued since the later of `created` and `updated`); GitHub `/actions/runs` (last 10).
  Runner capacity is not polled: listing runners needs an admin token and the hub's forge tokens stay read-only.
- **k3s**: nodes (ready, kubelet version, control plane, OS image and kernel, cpu/mem allocatable + usage
  when metrics-server is present), every pod (per node, ready/containers/restarts), not-ready workloads,
  recent warning events, the system-upgrade-controller Plans (pinned version, nodes being upgraded) and the
  latest stable k3s (update.k3s.io, cached 6 h). Pod logs on demand (`GET /api/cluster/logs`, tail ≤ 2000
  lines, previous instance optional). Upgrades (owner decision 2026-12-14): the `cluster.upgrade` action
  opens a PR in the GitOps repo setting both k3s Plans' version (or bumping the `os-upgrade` Plan's run
  label); Flux and the controller roll it out after merge. Nodes no Plan selects (burst tiers) are shown as
  upgraded by hand.
- **tailscale** (API): devices, online, key expiry, update available, tags, authorisation.
- **printer3d** (`PRUSALINK_URL`, `PRUSALINK_API_KEY`, optional): PrusaLink v1 status and job (state, progress,
  time left, temperatures, preview path), job history kept across polls, `GET /api/printer3d/thumbnail` proxy.
- **printer** (`PRINTER_URL`, optional): IPP Get-Printer-Attributes plus HP LEDM pages: state, alerts, ink, trays,
  page counters. A failed poll (printer off) keeps the last snapshot; metrics `printer.ink`, `printer.pages`.

### Write actions (plan → confirm → execute; dry-run default)

1. **New container** (`community-scripts.launch`, design doc in ADR 0001 #11).
   Input: node (one of `SITE_LANES`), app slug (catalog from the `{scripts mirror}` listing reported by that node's daemon;
   the community-scripts JSON catalog only adds names and ports), hostname, exposure (`gated` default, `open`,
   `none`), upstream port. Plan, for a lane on VLAN `L` (1 to 9): NN = lowest free 04 to 99 not used by any CT/VM including
   stopped ones; CTID `LNN`; IP `10.100.L.NN`; MAC `02:ab:cd:00:0L:NN`; Kea reservation (check-then-create, reclaim
   only with exact convention MAC, reclaim requires separate confirmation listing all three
   records); executor job on the node with the lane's bridge and VLAN tag; Unbound host override; Caddy subdomain (access
   list per exposure) + handle; vzdump job membership. DNS: with the default `SITE_LOCAL_DNS=wildcard` no record is written
   (verified 2026-12-14: `*.example.net` is a Cloudflare wildcard and Unbound has no host overrides; the deploy
   design's Unbound step only applies to split-horizon setups). Confirm by typing the hostname. Execute step by step, stop at
   first failure, show which steps completed. A node whose daemon is older than 0.1.5 is refused: it would ignore the
   bridge and VLAN and put the container on the management network.
2. **Tailscale**: authorise device, set tags, disable key expiry, remove device.
3. **Cluster spin-up**: deploy a workload from `apps/hub/src/catalog/k8s/*.yaml` templates
   (name, image, replicas, port, node selector floor/burst). Plan = server-side dry-run result.
4. **Proxmox power**: start / shutdown / reboot a VM or LXC. A start or reboot takes one confirm button on the plan page (the
   web sends the guest's name itself); a shutdown is confirmed by typing the name.
5. **Queue reorder** (`queue.reorder`): set the order of the waiting entries in one agent-heavy lane on one host (see agentQueue).
6. **Update containers** (`guest.update`; refused below 500 MB free on a container that is over 70 % full): packages or app of 1 to 50 running LXCs, one job per container. Different
   containers run side by side, up to 4 per machine (one by one on a daemon older than 0.1.9), also from different plans; updates of the
   same container take turns. One that fails stops no other, except an update of that same container that was planned before the failure: its success would
   delete the snapshot from before it. When the machine does not pick a job up within 15 minutes, the rest of the run is not started. The plan warns about storage above 85 % and containers without a backup from the last week. Confirm
   with the container's name, or `update N containers`.
7. **Change a backup job** (`proxmox.backup-job`): switches one vzdump job on, or adds containers and VMs to its list (existing
   members stay). A step that adds to such a list (`addToList`) reads the list again right before writing, so members that
   joined meanwhile are kept. Refused for a job that picks its members itself or runs on another node; the plan says how many stay
   without a backup. Confirm with the job id.
   **Back up now** (`proxmox.backup-now`): starts one vzdump of one container or VM, to the storage of its job, else of its last
   good backup. Never prunes (`remove: 0`). Refused, naming the role to grant, when the token lacks `Datastore.AllocateSpace` on
   that storage. Overwatch starts it and does not wait: the result comes from the task history.
8. **Wake a device** (`device.wake`): a saved device, sent by an online host on the same network (Proxmox nodes first). The web
   sends the confirmation itself: one click, because turning a device on destroys nothing. It is planned, dry-run gated and
   audited like the rest.
9. **Align** (`homelab.align`): the chosen fixes from Containers, Address trouble, as one plan, DHCP first, then
   Caddy, then container networks, each service applied once, stop at the first failure. Any route but Overwatch's own can be switched; every other fix is
   accepted only while the live records call for it: OPNsense creates a
   record when a set names an id that is gone. One confirm button, or typing `delete N` when it deletes.

All writes: audit row (who, when, plan JSON, dryRun flag, step results). In dry-run, execution
returns the exact requests that **would** be sent.

### Hub API (all under `/api`, Zod-validated both directions, auth required except daemon routes)

| Route | |
|---|---|
| `POST /daemon/v1/report` | bearer host token |
| `GET /daemon/v1/jobs/next`, `POST /daemon/v1/jobs/:id/result` | bearer host token, executor hosts, and `pi` hosts for `host.update` only |
| `GET /cluster/updates`, `POST /cluster/updates/:hostId/cancel` | owner; package updates per Pi, and taking back one that waits |
| `GET /activity/now` | what runs now, how many jobs wait, and what ended in the last day (agent threads, agent jobs, CI, Overwatch's own actions; no practice runs) |
| `GET /overview` | the home screen payload (attention items + summary) |
| `GET /hosts`, `GET /hosts/:id` | latest daemon data |
| `POST /hosts` | enrol: create host, return token once (stored hashed) |
| `GET /projects` | merged across hosts, filters: dirty, unpushed, no-remote, stale, plain |
| `GET /integrations`, `GET /integrations/:id` | |
| `GET /metrics?series=&host=&from=&to=` | time series |
| `GET /threads`, `GET /skills`, `GET /queue` | aggregates |
| `GET /actions`, `POST /actions/:id/plan`, `POST /actions/plans/:planId/execute` | writes |
| `GET /print`, `GET /print/options`, `POST /print?copies=&...`, `DELETE /print/jobs/:id` | print a PDF/JPEG/PNG/text upload through a local CUPS queue (`PRINT_QUEUE`) with the printer's own options (`ppd.<Key>=<Choice>`); jobs wait while the printer is off |
| `GET /scan`, `POST /scan`, `GET /scans`, `GET /scans/:id/file[?download=1]`, `DELETE /scans/:id`, `POST /scans/:id/print?copies=` | scan through an eSCL scanner (`SCANNER_URL`), keep recent scans 7 days / 500 MB, print a stored scan (copy) |
| `GET /audit` | |
| `GET /traces?host=&project=&model=&tool=&session=&q=&before=&limit=` | model requests (metadata only: time, host, project, session, model, tokens, tool names; never prompt or response text), newest first; `q` matches inside project, model, session or a tool name; `before` is the previous page's `(at, host, id)` cursor; the first page adds filter choices (7 days) and per-host capture health; kept 30 days |
| `GET /alerts`, `POST /alerts/test` | phone-alert status (Home Assistant notify service, `HA_URL`/`HA_TOKEN`/`ALERT_NOTIFY_SERVICE`) and a test notification (audited) |
| `GET /storage/ignored`, `POST /storage/ignored` | volumes the owner ignores; they leave host disks, totals, alerts, `host.disk.max` and the Homelab storage list. A view preference, so not audited |
| `GET /homelab` | lanes with the identity the next container gets, updates per container, security notices, Wake-on-LAN devices and suggestions, and `alignment` (below) |
| `POST /homelab/findings` | mark a notice as intended, or report it again (audited) |
| `POST /homelab/devices`, `DELETE /homelab/devices/:id` | saved Wake-on-LAN devices |
| `GET /events` | SSE stream of change notifications |

### "Attention" engine (the point of the app)

`GET /overview` derives a ranked list of things that need the owner, e.g.: uncommitted changes older
than 3 days; branches never pushed; projects with no remote; failing CI on default branches;
CI runs waiting for a runner 15 min or more (critical from 60) or running 60 min or more, one item per repo (runs
waiting on an approval, environment or concurrency rule do not count; GitHub is limited to its last 10 runs per repo,
so a queued run buried under 10 newer ones is not seen; skipped while the forges poll is failing; the running kind
is dashboard-only, never pushed to the phone);
PRs waiting; disks > 85 %; Pi throttling; hosts silent > 3 reporting intervals; Proxmox guests
stopped that were running yesterday; OPNsense firmware updates; Tailscale keys expiring < 14 d;
agent jobs failed in the last 24 h; stale LLM threads with uncommitted work in their worktree.
Each item links to its source.

**Security notices** (`homelab:*`, one item per kind, linking to `/homelab#security`), computed from the Proxmox and OPNsense
snapshots: Caddy sites without an access list, login or client certificate (a subdomain does not inherit its parent's list; an
inverted list does not count); sites whose upstream is an address of the plan (NN 04 to 99) that no guest, lease,
ARP entry or reservation of an existing guest uses; privileged containers; containers whose MAC or VLAN differs from their CTID's (a container may move to another node); running
containers that do not start at boot; installed protection (CrowdSec, IDS) that is stopped. The owner can mark each notice as
intended: it stays listed but leaves Attention. The mark covers that situation only: another container under the same CTID,
another drift from the plan or another upstream is a new notice. Phone alerts are sent per notice, not per item. When a source
is unreachable, or Caddy or the service list may not be read, the Security tab says what is not checked.
**Alignment** (`/homelab#alignment`, the filter "Address trouble"): containers, Kea reservations and Caddy routes side by side. The container leads: the CTID
gives MAC, VLAN and address, and the reservation carries the container's name. Public hostnames are never judged. It lists, with a
fix where one is possible: a missing, misnamed or misplaced reservation; a MAC or VLAN that differs from the CTID; a route that
is on while its container is stopped; routes, hostnames and plan reservations that no container uses. Not covered: VMs, routes
to a name or another network, firewall aliases, and CTID changes (those need a backup and restore).
**Routes follow containers** (not in dry-run): once a minute a route whose container was seen stopped for 15 minutes, or was
stopped by Overwatch, is switched off (not when another machine answers on that address), and one that Overwatch switched off is switched on again when that container runs. It never touches
the hostname of `PUBLIC_URL` or `OIDC_ISSUER`, never acts on readings older than 3 minutes or for a node that is offline, reads both
systems again right before a switch, and never gives a route to another container that takes over the ID (told apart by name). A failed run is retried after 15 minutes.
Containers with security updates (warn), apps with a newer release (info) and nodes whose containers are not checked (info, one
item per node, until its daemon can check) raise items linking to `/homelab#updates`.
App versions are compared with the latest GitHub release, looked up at most every 6 h per repository (9 per 10 minutes, below
the anonymous limit).

**Config drift** (`config-drift`, info, one item per host): only hosts with the `workstation` role take part (a
server or Pi would otherwise be flagged for every file and flag the workstations in turn). Offline hosts are included on
their stored section, but a host whose `HostInfo.collectors` is known and lacks `agentConfig` is ignored (its stored
section is stale). The newest copy of a path is the hash with the latest `modifiedAt` (by mtime, not content; a deleted
file never wins). A host differs when its hash for a path is not the newest, when it lacks a path another host has
(unless its own list is truncated), or when another host has a user skill (claude, agents, codex scopes; not plugin
skills) it lacks. An unreadable file is neither different nor missing. A host with different `[agent_config] paths` will
show files as missing. The title names the host holding most of the newest copies; the detail lists up to 5 files and
skills. Nothing is raised with fewer than two participating hosts. `GET /hosts/:id` carries the per-file comparison
(`agentConfigView`, with the newest copy's host and time) for the page of a machine.

### Metrics ("everything")

Host CPU/mem/load/disk/net/temp and GPU use/memory/temperature history (24 h peaks on the host meters); Proxmox guest resource history; WAN throughput and
gateway latency/loss; DHCP lease counts; CI pass rate and duration per repo; PR age; commit
activity per project per day (heatmap); dirty-project count over time; agent-queue throughput,
wait time, peak memory; LLM threads per day per source and per project; skills count and
duplicates across ecosystems; cluster pod restarts.

## 3. Web (`apps/web`)

Mobile-first, works at 320 px. Five areas (top bar on desktop, bottom bar on mobile) with a strip of pages below them,
all defined in `src/nav.ts`; search (`⌘K`, `/`) jumps to any container, machine, project, site or page:
- **Home**: a one-sentence headline, the attention list, tiles, recent work. **Fix with agent** turns picked attention items
  into an editable Claude Code prompt and a copyable `cd <folder> && claude -- '<prompt>'` command; nothing runs from the
  browser.
- **Homelab**: Containers (one list with search: what needs you with its button, then the rest; **New container** at
  `/homelab/new`, one page per container or VM at `/homelab/guests/:vmid`), Security, Network (OPNsense), Tailscale, Cluster (Pi
  nodes, pods, spin-up). The filters of Containers are Needs you (`#needs`), Updates (`#updates`), Backup trouble (`#backups`,
  with the backup jobs) and Address trouble (`#alignment`). These and the sections of `/homelab` are in the URL hash, which
  alerts link to.
- **Machines**: Machines (one list of machines and Proxmox nodes, what needs you first, a node's containers folded under it, and one
  page per machine at `/hosts/:id`), Charts (metrics). The filters of Machines are Needs you (`/hosts#needs`), Disks (`/storage`) and
  Other devices (`/homelab#wake`: Wake-on-LAN, and what could run a daemon). `/homelab#nodes` opens Machines.
- **Code**: Projects (one list, clones and worktrees joined, with CI, pull requests and loose ends, and one page per project at
  `/projects?host=<id>&path=<folder>`; the filters are `?filter=needs` and the project flags), Agents (**Jobs** at `/queue`: one section per
  agent-heavy lane with running jobs or held leases first, then waiting entries, with a per-lane Reorder mode with Up, Down and Top
  controls that opens the `queue.reorder` plan, then what ended; **Threads** at `/dev`), AI use (cost at `/usage`, every request at
  `/traces`), Skills. `/dev?repo=` opens the project.
- **Tools**: Print (upload a file, printer settings and preview, queue, printer status panel), Scan (glass or feeder,
  presets, preview, share, copy), Actions (plan → confirm → result, earlier plans, audit log), Settings (theme, integration
status, host enrolment). Dark and light themes via CSS custom properties. Live updates via SSE.
Accessible: semantic HTML, keyboard reachable, visible focus, contrast AA.

## 4. Delivery

- `pnpm dev` starts hub + web with `OVERWATCH_DEV_AUTH=1` and a seeded fake-daemon script.
- `pnpm check` = typecheck + lint + format + tests. `cargo fmt --check && cargo clippy -D warnings && cargo test`.
- Contract test: `overwatchd once --print | pnpm --filter @overwatch/protocol validate-report`.
- Forgejo Actions CI runs all of the above.
- Out of MVP: Windows, multi-user, notifications (push/HA), historical log search.

## 5. Extensibility and updates (owner requirement 2026-12-14)

"Both should be easily updatable when extending features or reporting from daemon."

### Protocol evolution

- Within `protocol: 1`, changes are **additive only**: new optional sections, new optional fields.
  A breaking change bumps `protocol` and the hub accepts both versions during the transition.
- `HostInfo.collectors` (optional, string[]) advertises which collectors the daemon runs.
- **Unknown sections are not dropped.** The hub validates known sections with their schema and stores
  any other top-level key as a *generic section* (name `^[a-z][a-zA-Z0-9]{1,40}$`, JSON object, max
  256 KiB, max 16 per report). The web shows generic sections on the host page as a readable
  key/value tree, so a new daemon collector is visible before the hub or web has a dedicated view.
  Promoting it later = add a Zod schema in `packages/protocol` + a view.
- Older daemons simply omit newer sections; the hub never requires an optional section.

### Adding things (documented in `docs/extending.md`)

- **Daemon collector**: one file in `daemon/src/collectors/`, implementing the `Collector` trait
  (`name`, default interval, `collect() -> Option<Result<Value>>`), plus one line in the registry.
  Intervals live in a generic `[intervals]` name → seconds map, so no config struct change.
- **Hub integration**: one folder in `apps/hub/src/integrations/` + one registry line.
- **Daemon section view**: Zod schema in `packages/protocol` + a component in `apps/web`.

### Daemon self-update

- Release flow: tag `daemon-v*` -> `release.yml` builds the Linux targets without secrets, signs them with
  **ed25519** (private key only in the Forgejo secret `OVERWATCH_RELEASE_SIGNING_KEY`, used by a prebuilt signer
  in a job that runs no cargo) and creates a Forgejo **pre-release**. The owner then runs
  `daemon/scripts/release-local.sh` on a Mac, which uploads unsigned macOS binaries plus `macos.sha256` and
  dispatches `release-sign-macos.yml`. That workflow (main only, owner only) verifies the Linux signatures against
  the tag's public key and the macOS checksums, signs the macOS binaries, writes `manifest.json`
  (`{ version, targets: { <target>: { file, sha256 } } }`) with all four targets and clears the pre-release flag.
  Assets: `overwatchd-<target>`, `overwatchd-<target>.sig`, `manifest.json`. The hub mirrors only final releases.
- The public key is committed at `daemon/release-pubkey.txt` and embedded at compile time. A build
  without it has self-update disabled.
- The hub mirrors the latest release (it polls the manifest with its forge token, caches the
  binaries under `DAEMON_RELEASES_DIR`) and serves:
  `GET /api/daemon/v1/update?target=&current=` → 204 or `{ version, sha256, signature, path }`, and
  the binary at that `path`. The report response body is `{ updateAvailable: boolean }`.
- The daemon checks on `updateAvailable` and every 6 h (`[update] auto = true` default), downloads to
  a temp file next to its own executable, verifies sha256 **and** the ed25519 signature against the
  embedded key, refuses downgrades, atomically renames over itself and exits 0 so launchd
  (`KeepAlive`) or systemd (`Restart=always`) restarts it. `overwatchd update` triggers it manually.
  A compromised hub therefore still cannot run arbitrary code on hosts (ADR 0001 #10 holds).
- Linux system installs place the binary at `/var/lib/overwatchd/bin/overwatchd` (systemd
  `StateDirectory`), so the unprivileged service user can replace it under `ProtectSystem=strict`.
  macOS installs use `~/.local/bin/overwatchd`.
- The UI shows each host's daemon version against the latest release; outdated daemons are an
  attention item, with an "update now" button that sets `updateAvailable` on the next report.

### Hub update

- `deploy/update-hub.sh`: `git fetch` + fast-forward to `origin/main` (or a given tag), then
  `install-hub.sh` (install, build, migrations apply on boot, restart). Optional
  `overwatch-hub-update.timer` (daily), disabled by default.
- `/api/health` returns the hub version (package version + git sha); the web shows it in Settings.

## 6. Auto-discovery and onboarding (owner requirement 2026-12-14)

"Can the hub find the daemons on the network like Home Assistant does, or vice versa? So it can be
automatically onboarded, less config."

Daemons keep **no inbound ports** (ADR 0001 #4), so the daemon finds the hub; the hub finds hosts
that have *no* daemon from data it already has.

### Daemon → hub: discovery + pairing

1. **Locate.** `hub_url` from config if set; otherwise browse mDNS/DNS-SD for `_overwatch._tcp.local`
   (TXT `url=https://…`, `v=1`) for up to 10 s, retrying with backoff. mDNS crosses VLANs only via the
   OPNsense mDNS repeater; hosts installed from the hub's install script get the URL embedded, so
   they don't need mDNS at all.
2. **Authenticate the hub.** Discovery only *locates*. The daemon talks to the discovered URL only
   over HTTPS with normal certificate validation (or a configured pinned CA). A spoofed mDNS answer
   pointing elsewhere fails TLS for the advertised name, and the daemon never sends reports before
   pairing completes.
3. **Request.** `POST /api/daemon/v1/pair` `{ host: HostInfo, code, secret }`: `code` is 6 random
   digits shown to the user, `secret` 32 random bytes known only to the daemon. The hub creates a
   *pending host* (expires after 1 h; max 20 pending; per-IP rate limit) and returns `{ pairingId }`.
4. **Approve.** The daemon logs `Pairing code 482 193 — approve "mbp" in Overwatch` and polls
   `GET /api/daemon/v1/pair/:pairingId` with `secret`. The web shows a **Discovered** list
   (hostname, OS, model, source IP, code) and an attention item. The owner compares the code and
   approves (optionally adjusting roles) or rejects.
5. **Token.** On approval, the next poll with the matching `secret` returns the host bearer token
   **once**; the daemon writes it to `token_file` (0600) and the resolved hub URL to its config, then
   starts reporting. Expired → the daemon immediately requests a new code. Rejected → it retries with a
   new code after 1 h.

`overwatchd pair` runs this interactively in a terminal; `overwatchd run` runs it automatically when
it has no token.

### Zero-config install from the hub

`GET /install.sh` (served by the hub, behind the same Caddy access list) detects OS/arch, downloads the
signed binary from `GET /api/daemon/v1/bootstrap/:target` (the mirrored release, no auth: binaries are
not secret), verifies sha256 **and** the ed25519 signature with `openssl` against the public key
embedded in the script, installs it (launchd / systemd as in section 5), writes `hub_url`, and starts
the service, which then pairs. One line per host:

```sh
curl -fsSL https://overwatch.example.net/install.sh | sh          # add: -s -- --roles pi,k3s
```

### Hub → hosts: "not monitored"

The hub cross-references **Tailscale devices**, **Kea leases/reservations** and **Proxmox nodes** against
enrolled hosts (match on hostname, then IP/MAC) and lists those without a daemon under **Not monitored**,
on Machines, Other devices, each with the install one-liner (and roles pre-filled: `pve` for the Proxmox node, `pi` for a VLAN / Pi
models). A lease with no other source and no Pi signal is a **network device** (plug, proxy, IoT): listed
apart, without an install command. **Proxmox guests** are monitored by the Proxmox integration, so they and
their leases (same name, or the CTID 6NN ↔ 02:ab:cd:00:06:NN MAC) are never listed; Hosts folds them under
their node (owner decision 2026-12-14). Entries can be dismissed (stored) so the list stays useful.

### Hub mDNS advertisement

The hub advertises `_overwatch._tcp` on its LAN interface with TXT `url=$PUBLIC_URL`, `v=1`
(`OVERWATCH_MDNS=true` default; set false to disable).
