# ADR 0001: Overwatch architecture

Date: 2026-12-13
Status: accepted (owner answers 2026-12-13 23:10–23:30 CET; remaining choices delegated to the agent)

## Context

The owner runs many projects, agents and homelab services across a Mac, Linux hosts, Proxmox,
OPNsense and a Raspberry Pi k3s cluster, and loses track of what is happening where.
Overwatch is one dashboard over all of it, usable on desktop and mobile.

## Decisions

| # | Decision | Source |
|---|---|---|
| 1 | Repo `git.example.net/Projects/overwatch` | owner |
| 2 | **Hub**: TypeScript. Fastify 5 + Zod 4 contracts, React 19 + Vite SPA, served by the hub | agent ("TS is fine if decently performant") |
| 3 | **Daemon** `overwatchd`: Rust, single static binary, no async runtime, synchronous collectors on a timer. Targets `aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl` | owner asked for the lowest-consumption daemon; Rust beats Go on RSS (no GC heap, no runtime) |
| 4 | Daemons **push** reports to the hub over HTTPS (`POST /api/daemon/v1/report`) with a per-host bearer token. No inbound ports on hosts | agent |
| 5 | Storage: **SQLite** (better-sqlite3) via **Drizzle**, migrations owned by drizzle-kit. Single-user, single-container; no extra Postgres service to run | agent |
| 6 | Hosting: runs **natively** (Node + systemd unit, no Docker) in a Proxmox LXC under the site identity convention (CTID 6NN ↔ 10.100.6.NN ↔ `02:ab:cd:00:06:NN`). Reachable over LAN + Tailscale; Caddy subdomain gated by the `LAN and VPN` access list | owner |
| 7 | Auth: **Better Auth** with the generic OIDC plugin against **Authentik** (`auth.example.net`). Single allowed subject/email from config. Local dev uses an explicit `OVERWATCH_DEV_AUTH=1` bypass that refuses to start when `NODE_ENV=production` | agent, per house rule "never hand-roll auth" |
| 8 | **Integrations are modules** behind one interface (`apps/hub/src/integrations/<id>/`): config schema (Zod, from env), `poll()` → typed snapshot, optional `actions`. A module with missing config is reported as "not configured", never crashes the hub | owner ("modular") |
| 9 | **Write actions** produce a full plan first (every API call / job), require a typed confirmation (amended 2026-12-23: starting or restarting a guest takes one confirm button on the plan page, and waking a device one tap, because neither destroys anything; amended 2026-12-24: so do container updates, which take a snapshot first, and switching on or adding to a backup job and starting one backup, which delete nothing, and aligning records without deleting any; shutdowns, new containers, cluster upgrades and everything else keep typing; amended 2026-12-24 on the owner's request: Overwatch switches the Caddy routes of a stopped container off, and back on when it runs, without a confirmation. It only undoes its own switches, never touches its own hostname or its login's, and is planned and audited like the rest), and are **dry-run by default** (`OVERWATCH_DRY_RUN=true`). Every plan and execution is written to an audit table | owner |
| 10 | Community-scripts run via the **daemon on the PVE host pulling executor jobs** from the hub. Closed job-kind set; free-form commands impossible by contract. Executor is off unless `executor.enabled = true` in that daemon's config. The hub never holds SSH keys to the hypervisor. Amended 2026-12-24: a daemon with the `pi` role in its own config also takes one job without that flag, `host.update` (no input, installs the Pi's waiting packages); `[os_update] enabled = false` there turns it off | owner |
| 11 | Proxmox lane follows the site deploy design: allocate N from Proxmox (incl. stopped CTs), Kea reservation first, install with `CHOICE=1 var_ctid var_hostname var_mac` from the **local script mirror**, then Caddy subdomain/handle (an Unbound override only with `SITE_LOCAL_DNS=unbound`: amended 2026-12-14, since `*.example.net` is a Cloudflare wildcard and Unbound holds no host overrides), then add to the vzdump job. Reclaim requires the exact convention MAC | prior accepted design |
| 12 | Cluster spin-up uses the Kubernetes API with **server-side dry-run** (`dryRun=All`) for the plan, then a real apply on confirm. Workloads limited to a template catalog | agent |
| 13 | Live UI updates via **Server-Sent Events**; no WebSocket dependency | agent |
| 14 | Windows is out of scope | owner |

## Consequences

- No nested containers: the hub is built from a checkout on the LXC (`deploy/install-hub.sh`) and runs as `overwatch-hub.service`. better-sqlite3 uses its prebuilt linux binary (build tools only as fallback).
- Rust cross-compilation in CI needs `cargo-zigbuild` (or `cross`); the Forgejo runner must have it.
- OPNsense writes need an API key with write privileges scoped to Kea, Unbound and Caddy. The
  existing OPNsense MCP stays read-only; Overwatch's key is separate and lives in the hub's env.
- Open items before live writes: PVE host IP + node name, rootfs storage pool, vzdump job id,
  bridge/VLAN confirmation (`vmbr` + tag), local mirror path on the PVE host.
