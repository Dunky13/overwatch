# overwatchd

Rust daemon for Overwatch: one process, one timer thread, no async runtime. It collects host facts and
pushes them (gzip JSON, bearer token) to the hub. No inbound ports. Contract: `packages/protocol/src/daemon.ts`.
Design: `docs/spec.md` sections 1, 5, 6. Extending: `docs/extending.md`.

## Commands

| Command | What it does |
|---|---|
| `overwatchd run` | Report loop (pairs first if there is no token). |
| `overwatchd once --print` | One full report as JSON on stdout. Needs no hub or token. |
| `overwatchd pair` | Interactive pairing: shows a 6-digit code, waits for approval in the web UI. |
| `overwatchd update` | Check for, verify and apply a signed update now. |
| `overwatchd install [--hub URL] [--roles a,b] [--start] [--insecure-http]` | Write config + launchd plist / systemd unit; prints (or with `--start` runs) the start command. |
| `overwatchd version` | Print the version. |

`--config FILE` may precede any command.

## Config

`~/.config/overwatch/daemon.toml` (user installs) or `/etc/overwatch/daemon.toml` (Linux system installs).
Everything is optional; unknown keys are rejected.

```toml
hub_url = "https://overwatch.example.net"   # https only; omit to find the hub via mDNS (_overwatch._tcp) for pairing
# insecure_http = true                   # dev only: allows an http:// hub_url; logged loudly on every start
token_file = "~/.config/overwatch/token" # default: `token` next to the config; written by pairing (0600)
ca_file = "/etc/overwatch/ca.pem"        # optional: trust only this CA bundle for the hub
roles = ["workstation"]                  # workstation | server | pve | pi | k3s

[intervals]   # seconds, collector name (snake_case) -> interval; 0 disables. Defaults:
# system = 15  projects = 300  agent_queue = 20  llm_threads = 60  llm_usage = 300
# security = 3600  skills = 600  terminals = 30  tailscale = 60  containers = 60

[projects]
roots = ["~/code", "~/.t3/worktrees", "~/projects", "~/src"]
max_depth = 4
ignore = ["node_modules", "target", ".venv", "vendor", "dist", "build", ".cache"]
# git_threads = 2      # concurrent git processes in a scan; default min(4, cores / 2), at least 1

[update]
auto = true          # signed self-update (needs a build with daemon/release-pubkey.txt)

[os_update]          # Raspberry Pis (role "pi") only: install the Pi's package updates when the owner asks for it in the hub
enabled = true

[executor]           # PVE host only
enabled = false
scripts_dir = "/usr/local/community-scripts"
```

Project git facts include `commitsByDay` (one `git log --all --since=90.days --format=%cs` per repo, cached with the other
git facts) and the host info carries `reportIntervalSec` (the `system` interval).

Collectors whose tool is missing are omitted from the report; a collector that fails reports
`{ok:false,error}`. External commands run directly (never through a shell) with a 10 s timeout.

## Onboarding (no token to copy)

1. Install the binary and run `overwatchd install --hub https://overwatch.example.net --roles pi --start`
   (the hub's `install.sh` does exactly this). `--hub` can be left out when the hub advertises itself via mDNS
   (`_overwatch._tcp`, TXT `url=https://…`, `v=1`; crosses VLANs only through the OPNsense mDNS repeater).
2. The service has no token, so it pairs: it POSTs its host info plus a random 6-digit code and a 32-byte secret
   to `/api/daemon/v1/pair` and logs `Pairing code 482 193 — approve "<host>" in Overwatch at <url>`.
3. Approve it in the web UI (compare the code). The daemon polls with the secret, receives the token once,
   writes `token_file` (0600) and `hub_url` into the config, and starts reporting without a restart.
   An expired request is replaced by a new code at once; a rejected one retries after 1 h.

Discovery only locates the hub **for pairing**: an existing token is never sent to an mDNS-discovered URL (it is
bound to the `hub_url` persisted when it was issued; a token without a `hub_url` is ignored and the daemon pairs again).
`--hub` must be https; `--insecure-http` (dev only) allows plain http, persists `insecure_http = true` and warns on every start.
Discovery only locates the hub. Discovered URLs must be `https://` and pass normal TLS validation (or
`ca_file`); nothing is reported before pairing finishes. mDNS is a small hand-rolled one-shot query
(`src/discover.rs`) used only while pairing, so the resident binary carries no mDNS crate.

## Install

Binaries come from the Forgejo release `daemon-vX.Y.Z` (`overwatchd-<target>` + `.sig` + `manifest.json`).

- **macOS**: `deploy/install-daemon.sh ./overwatchd` (binary in `~/.local/bin`), then the printed
  `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.overwatchd.plist`.
- **Linux / Pi / k3s node**: `sudo OVERWATCH_USER=<svc user> deploy/install-daemon.sh ./overwatchd --system`
  (binary in `/var/lib/overwatchd/bin`, the unit's StateDirectory, so self-update works under
  `ProtectSystem=strict`; config in `/etc/overwatch`). Hardened unit, memory capped at 64 MB.
- **PVE host**: `sudo OVERWATCH_EXECUTOR=1 OVERWATCH_ROLES='"pve"' deploy/install-daemon.sh ./overwatchd --system`, then set
  `[executor] enabled = true`. This runs the service as root, keeps `/var/lib/overwatchd` and `/etc/overwatch`
  root-owned (nothing root executes is writable by another user) and installs the drop-in
  `deploy/systemd/executor.conf.example` (root needs `pct`/`pvesh` and unrestricted paths). Executor hosts also report an
  `executorCatalog` section (the slugs in `{scripts_dir}/ct/*.sh`, every 10 min). Jobs carrying a `deadline` are refused
  (reported `failed`) once it has passed. Executor jobs run
  `bash {scripts_dir}/ct/{app}.sh` with a cleared environment (`CHOICE=1 mode=default var_ctid var_hostname var_mac`).

## Package updates of a Raspberry Pi

A daemon with the `pi` role that runs as root reports the package updates waiting on the Pi and its installed packages (`osUpdates`), and installs updates
on a `host.update` job. The job takes no input; the script is fixed in `src/collectors/os_updates.rs`. It runs as the unit
`overwatch-os-update`, outside the daemon's own read-only service, and logs to `/var/lib/overwatchd/os-update.log`. While it
runs, `poweroff` and `reboot` are refused. `[os_update] enabled = false` on the Pi turns both off.

## Executor cancellation

If the hub answers 409 to a progress/result POST (it gave up on the job), the daemon kills the install's whole process
group, logs loudly with the CTID (a partial container may exist), and does not retry. A job `deadline` is enforced
while running as well as at start (killed, reported `failed`). Cancellation is noticed on the next progress POST (≤5 s).

## Self-update and releases

`[update] auto = true` (default): after a report response with `updateAvailable`, and every 6 h, the daemon asks
`GET /api/daemon/v1/update?target=<triple>&current=<version>`, downloads the binary next to itself, verifies
sha256 **and** an ed25519 signature against the key embedded from `daemon/release-pubkey.txt` at build time.
The signature covers the statement `overwatchd-release-v1\n{version}\n{target}\n{sha256}\n`, rebuilt by the daemon
from its own compile-time target, the offered version and the sha256 it computed, so a hub cannot relabel an old
build as a newer one or serve another architecture. Equal/older versions are refused; renames over itself and exits 0 so launchd/systemd restarts it. Builds without
`release-pubkey.txt` have self-update disabled (logged once).

Release (the signing key lives only in the Forgejo secret `OVERWATCH_RELEASE_SIGNING_KEY`, a base64 32-byte seed; it is only ever used by the prebuilt `sign` binary in a job that runs no cargo):

1. One-time: set the Forgejo repo variable `OVERWATCH_RELEASE_ACTOR` to the owner's username (only that user's token may dispatch signing).
2. Bump `version` in `Cargo.toml`, merge, then `git tag daemon-vX.Y.Z && git push origin daemon-vX.Y.Z`. `release.yml` builds and signs the Linux targets and creates a **pre-release**.
3. When that run is green, on a Mac at that tag (`git fetch --tags && git checkout daemon-vX.Y.Z`):
   `FORGEJO_TOKEN_FILE=~/.config/forgejo-token daemon/scripts/release-local.sh X.Y.Z`
   (token needs repo write). It builds both Apple targets, uploads them unsigned with `macos.sha256`, and dispatches `release-sign-macos.yml` on `main`.
4. That workflow checks out the tag, verifies the Linux signatures against the tag's `release-pubkey.txt` and the macOS checksums, signs the Apple binaries, writes `manifest.json` for all four targets and clears the pre-release flag only when all four are signed.

`sign sign FILE VERSION` writes `FILE.sig`; `cargo run --example sign -- pubkey` (with the key in the env) prints the public key for `release-pubkey.txt`.

## Footprint

The target (idle RSS < 10 MB, CPU < 0.5 % on a Pi 4) is evaluated on Linux/Pi. It has **not been measured on a real
Pi 4 yet**; the numbers below come from an M-series MacBook and an aarch64-musl Docker VM.

Measured on an M-series MacBook (macOS) with a heavy workload (220 projects, 6.5k T3 threads, 868 Claude transcripts),
`overwatchd run` against a local dummy hub, all collectors on, 11.5 min, `ps` RSS and `footprint` sampled every 9 s.
Before = commit 533d460, after = this branch, both measured side by side:

| | before | after |
|---|---|---|
| Release binary (`opt-level="z"`, LTO, strip, `panic="abort"`) | 2.71 MB | 2.75 MB (Linux aarch64-musl: 3.23 -> 3.30 MB) |
| First cycle peak, RSS / footprint | 34-44 / 37 MB | 18.5 / 14 MB |
| Steady RSS (median after the first minute) | 16.5-18.7 MB (8-34, see below) | 13.8 MB (8-18) |
| Steady footprint (macOS physical footprint) | 22-30 MB | 14 MB |
| Steady CPU of the daemon (git children excluded) | 0.46-0.52 % of one core | 0.41 % |
| Idle (projects, llmUsage, llmThreads, skills off): RSS / footprint / CPU | 13.3 / 6.0 MB / 0.15 % | 12.3 / 5.5 MB / 0.04 % |
| First `once --print` (warm file cache) | 40 s | 19 s |
| `projects` first run / `llmUsage` first run | 32 s / 7.6 s | 8.8 s / 7.6 s |

Notes:

- macOS `ps` RSS is noisy: the OS compresses idle pages, so RSS of the same process drifts between 8 and 34 MB. The
  `footprint` column is the stable number. An estimated ~12 MB of the idle RSS is the floor of the linked system
  frameworks (IOKit/CoreFoundation, shared pages; judged from the idle run, not isolated); Linux musl builds have no
  such floor.
- Linux (aarch64-musl in a Docker VM, same 220 projects mounted read-only): `once --print` 71 s -> 39 s, daemon peak
  RSS (`VmHWM`) 9.9 -> 8.8 MB.
- What the heap held (dhat, `cargo run --release --features profiling -- once --print`): llmUsage dedupe hash sets
  2.6 MB and file table 1 MB, exe paths of every process (4 KiB each) 0.8 MB, scan listings 1.2 MB, a 3.5 MB line
  buffer at the peak (the 2 MiB per-line cap is unchanged: lowering it was not measured on its own and would undercount). libmalloc then kept ~16 MB resident for a ~4 MB live heap (fragmentation), so the global
  allocator is dlmalloc (+17 KB). `malloc_zone_pressure_relief` and mimalloc (+90 KB, C build) did not help.
- Git work runs on up to `git_threads` threads (4 in these runs), skips unchanged repos by HEAD/index/config/FETCH_HEAD and
  ref-directory mtimes, nested ones included (reftable repos: `reftable/tables.list`); status is refreshed at least every
  15 min, ref facts every hour, and failed or timed-out git calls are retried on the next scan. It spawns 6 instead of 8 processes per repo (the stash
  count and worktree list come from the file system when possible).
- Disks and sensors (~90 ms of IOKit work on macOS) are read every 60 s instead of every sample.
