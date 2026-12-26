# Operations

Short runbook for the hub (a Debian/Ubuntu LXC, native, no Docker) and the daemons.

## Install the hub

**Guided:** a site-specific setup wizard (not in this mirror) walks through CTID/IP/MAC, the Kea reservation,
the LXC from the local script mirror, the gated Caddy route, the Authentik app, Proxmox/OPNsense/forge/k3s/
Tailscale credentials (read-only forge tokens), writes one `hub.env` (0600) plus CA files under
`~/.config/overwatch/setup/`, then installs Node 24 and the hub on the LXC from a signed `hub-v*` tag.
The manual equivalent:

1. Check out the repo at `/opt/overwatch` (Node 24+, `corepack`).
2. `bash /opt/overwatch/deploy/install-hub.sh`. The first run creates `/etc/overwatch/hub.env` from
   `deploy/hub.env.example`; fill it in (at least `PUBLIC_URL`, the `OIDC_*` block, `OWNER_EMAIL`,
   `BETTER_AUTH_SECRET`) and run the script again. Put Caddy in front with the `LAN and VPN` access
   list and set `TRUST_PROXY=1` so per-IP pairing limits see the real client address.
3. For daemon updates and one-line installs add a release forge: `FORGES=[...]`, `DAEMON_RELEASE_REPO=...`.
   The mirror needs `daemon/release-pubkey.txt` in the checkout (the hub refuses to boot without it).
   For cluster upgrades add `CLUSTER_GITOPS_REPO` and `CLUSTER_GITOPS_TOKEN`. Forgejo tokens are per user, so
   mint it for a bot user that may write to that repo only, and protect its `main` (PR with your approval; the
   bot on no push/merge allowlist): Flux applies `main`, and upgrade jobs run as root on the nodes.
   The hub's k3s account needs `pods/log: get` (logs) and `plans.upgrade.cattle.io: get, list` (upgrade
   status); the setup wizard grants both.
4. Sign in via Authentik; `GET /api/health` shows the version and git sha.

## Onboard a host

- **One line on the host** (needs `curl` and OpenSSL 3; macOS ships LibreSSL, so `brew install openssl`
  and prefix `OPENSSL=/opt/homebrew/opt/openssl/bin/openssl`):
  `curl -fsSL https://overwatch.example.com/install.sh | sh` (add `-s -- --roles pi,k3s` for roles).
  The script verifies sha256 and the ed25519 release signature before installing.
- The daemon then pairs: it logs a six digit code. In the web (or `GET /api/pairings`) compare the code,
  adjust roles and approve; the daemon receives its token once and starts reporting. Pairings expire
  after 1 hour; an expired host shows a new code at once, a rejected host retries after 1 hour.
- **Not monitored** (`GET /api/discovery/unmonitored`) lists machines that could run a daemon but have none
  (Tailscale Linux/macOS, Proxmox nodes, Pi-subnet leases), each with its install command. DHCP-only entries
  are folded into **Network devices** without one. Proxmox guests are not listed: the Proxmox integration
  monitors them, and Hosts shows them under their node. Dismiss what should never be monitored.
- The hub advertises `_overwatch._tcp` over mDNS (`OVERWATCH_MDNS=false` disables). It crosses VLANs only
  with the OPNsense mDNS repeater; hosts installed from `install.sh` do not need it.
- Manual enrolment still works: `POST /api/hosts` returns a token once.

## Update

- **Release a hub version:** merges made in the Forgejo web UI are **not** signed by you, so `main` itself fails
  verification. Tag releases on your Mac instead: `git tag -s hub-vX.Y.Z -m "hub vX.Y.Z" origin/main && git push
  origin hub-vX.Y.Z`. `update-hub.sh latest` (what the daily timer runs) deploys the newest `hub-v*` tag.
  `/etc/overwatch/gnupg` is used as the GPG keyring automatically when it exists.
- **Hub:** `bash /opt/overwatch/deploy/update-hub.sh [tag|latest]` refuses a dirty checkout, **verifies the target commit
  or tag is signed by an allowed key**, fast-forwards (or checks out the tag), rebuilds as root, migrates and
  restarts. Trust is configured once, before the first run:
  - ssh signatures (default): put the maintainers' keys in `/etc/overwatch/allowed-signers`
    (`name@example.com ssh-ed25519 AAAA...`, the format of `git config gpg.ssh.allowedSignersFile`);
  - GPG signatures: set `OVERWATCH_GNUPGHOME=/path/to/keyring` (a GnuPG home holding only the trusted keys);
  - without either the script refuses to build. `OVERWATCH_ALLOW_UNSIGNED=1` is an explicit, loud opt-out for
    lab hubs only.

  Optional daily timer, off by default: see the header of `deploy/systemd/overwatch-hub-update.timer`
  (it runs the same script, so the same signature rule applies).
- **Daemons:** push a `daemon-vX.Y.Z` tag (CI signs Linux and creates a pre-release), then on a Mac at that tag run
  `FORGEJO_TOKEN_FILE=<file> daemon/scripts/release-local.sh X.Y.Z`; the `release-sign-macos.yml` workflow signs the
  macOS binaries inside Forgejo and finalises the release (details in `daemon/README.md`). The hub mirrors the signed release; daemons update on their own
  (`updateAvailable` in the report response), or press "update now" on a host
  (`POST /api/hosts/:id/update`). Outdated daemons show up as attention items.

## Update the Raspberry Pis

Cluster page, "System updates". Every Pi that boots over the network has its own copy of the system, so a change to the
golden image only reaches Pis made after it. Each Pi therefore installs its own updates, one at a time, the one that runs the
cluster last. A Pi that is off does it when it is next on. It needs daemon 0.1.7 on the Pi and the `pi` role.

- **A way back:** Overwatch makes none. On the NAS, before you start:
  `zfs snapshot <pool>/<path>/roots/<pi>@before-update`. To return: switch the Pi off, then `zfs rollback` to that snapshot. That undoes everything else
  written to its folder since, too.
- **The kernel** comes from the TFTP server and is not touched; it has its own procedure in the netboot repository.
- **Power:** a Pi refuses to shut down while it updates. Whatever cuts its power must first see that it is off. A
  scale-down that powers off a group of Pis must accept members that are off already, or one Pi that refuses leaves the
  others halted with the power on.
- Do not shut down the NAS during an update: the Pi would wait for its disk, and an emergency shutdown of the cluster waits
  for the Pi.
- **Failed or cut off:** the Cluster page shows the log and "Try again", which first finishes what was cut off.
- **Package versions** below it shows which packages the Pis have in different versions, and which Pis are behind. It needs daemon
  0.1.8; while a Pi is on, its list is at most 6 hours old, and it is made again after each update; a Pi that is off counts with its last one. A package that only some Pis have does not count.
  The golden image is not in the comparison.
- New golden image: update it too when you want new Pis to start current. Keep the old snapshot: the existing Pis are clones of it.

## Enable the executor on the PVE host

1. Mirror the community-scripts repo to the path in the daemon's `[executor] scripts_dir`.
2. Install the daemon on the PVE host with role `pve`, then in its `daemon.toml` set
   `[executor] enabled = true` (see `deploy/systemd/executor.conf.example`) and restart it.
3. In the hub, mark the host as an executor: tick "executor" when approving its pairing, or
   `PATCH /api/hosts/:id {"executor": true}` later (only hosts with the `pve` role qualify; dropping the role
   drops the flag). The daemon then reports its script mirror (`executorCatalog`), and **that mirror decides
   which apps can be launched**; `COMMUNITY_SCRIPTS_CATALOG_URL` only adds names and default ports.
4. Keep `OVERWATCH_DRY_RUN=true` until a plan looks right; only the literal `false` enables live writes.

A second Proxmox node works the same way: repeat steps 1 to 3 there. Until then its containers are listed as "not checked" on
Containers, Updates, and the node cannot be picked for a new container. Which nodes take new containers, on which VLAN and
bridge, is `SITE_LANES` in `hub.env` (it replaces `SITE_KEA_SUBNET`, which is ignored now).

New containers, container updates and Wake-on-LAN need daemon **0.1.5** or newer on the node.

### Updating containers

- Each container gets a snapshot `overwatch-preupdate-<unix time>` first. The job log ends with the command to undo the
  update; `pct listsnapshot <ctid>` shows the name too. To undo: `pct rollback <ctid> <snapshot>`.
- The snapshot stays until the next update that succeeds and grows with every change; remove it with
  `pct delsnapshot <ctid> <snapshot>` when storage is tight. It is on the same disk, so it is not a backup.
- After a failed update, roll back to its snapshot before you try again. A retry that fails too keeps both snapshots; one that
  succeeds deletes the older one. On ZFS only the newest snapshot can be rolled back to: delete the newer one first.
- An update that has started is not interrupted when the hub cancels or gives up waiting. A single step (one container's
  packages or app) is killed after 2 hours. The container's state is reported at the next hourly check.
- **App updates run current code from GitHub as root on the node.** `update-apps.sh` comes from the script mirror, but it
  fetches its helpers and the app's script from the `main` branch of community-scripts. Without internet they fail.

### Optional OPNsense privileges for the hub's API user

- **Diagnostics: ARP Table**: more Wake-on-LAN suggestions (devices without a DHCP lease) and fewer false "points at nothing"
  notices.
- **Status: Services**: lets Overwatch notice that CrowdSec or the IDS is stopped. It also allows restarting services, so
  leave it out if you prefer; the Security tab then says services are not checked.

### What a launch does and guards against

- Execution re-reads Proxmox, Kea, Unbound and Caddy and **refuses to run** (409, nothing written) if the
  allocation or any record changed since the plan; executions of the same action never overlap (container updates aside), so two plans
  cannot take the same CTID. Create a new plan after a refusal.
- The install job carries a deadline and is cancelled if the hub gives up (or if no daemon picks it up within
  15 minutes), so a plan that ended as failed never runs later. A hub restart marks interrupted executions
  failed and cancels their pending jobs.
- The last step resolves `https://<hostname>/` through real DNS and Caddy with normal TLS and retries for ~2
  minutes; any non-5xx answer passes. It is skipped for exposure `none`.
- A dry-run execution is terminal (`dry-run-complete`): make a new plan to run it for real.

## Cluster spin-up

Overwatch launches workloads into the `overwatch-apps` namespace by default (Flux-owned namespaces stay
untouched). The hub's service account reads cluster-wide but can only `create` Deployments/Services in
`overwatch-apps`; grant more namespaces explicitly with another Role/RoleBinding if you need them.

## Printing

The Print page uploads a PDF, JPEG, PNG or text file from the browser and prints it through a CUPS queue on the
hub's own LXC (CUPS listens on localhost only).

1. Allow hub to printer TCP 631 (IPP) and TCP 80 (HP status pages) in the firewall. The hub also opens :631 to show
   "Printer on/off".
2. With the printer switched on, run `bash /opt/overwatch/deploy/install-print.sh <queue> <ipp-uri>` on the hub host
   (e.g. `hp ipp://10.100.220.7/ipp/print`). It installs CUPS (localhost only, `MaxJobTime 0` so waiting jobs are
   never timed out) and creates a driverless IPP Everywhere queue; the driver is read from the printer.
3. Set `PRINT_QUEUE=<queue>` in `/etc/overwatch/hub.env` and restart the hub. Unset, the page says printing is
   not configured and the API answers 503.

The printer is often switched off. CUPS keeps the job and prints it once the printer is back, so a waiting job
under "Printer off" is normal, not an error. A file CUPS cannot convert stays in the queue marked "Can't print
this file" with the CUPS message. Cancel it from the queue list if it is no longer wanted.
Submitting and cancelling are written to the audit log.

Settings: the form offers the queue's own options (`lpoptions -p <queue> -l`: paper size, tray, paper type, quality,
plus any extra PPD keys under Advanced) and the generic ones (copies 1-99, colour, two-sided, orientation, page
range, pages per sheet, odd/even, reverse order, scaling). The last-used settings are kept in the browser.

Printer status: set `PRINTER_URL=http://<printer>` (optional) and the hub polls the printer every 2 minutes over IPP
(`:631`) and, for HP printers, the LEDM pages (`:80`: page counters, cartridges, alerts). The Print page shows
ink, paper trays, alerts and counters. A switched-off printer is not an error: the last good reading stays and is
shown as "Off, last seen ...". Attention items appear for ink at or below 10% (or its low level) and for printer
errors such as a paper jam or an open cover; informational `-report` reasons never alert.

## Phone alerts

New Attention items reach the phone through a Home Assistant notify service (the companion app).

1. In Home Assistant create a user for Overwatch that is **not** an administrator, and create a long-lived access
   token on that user (profile, Security). A long-lived token carries all of its user's rights, so a token on the
   owner's admin profile would be an admin token.
2. Set `HA_URL=http://10.100.220.2:8123`, `HA_TOKEN=<token>` and `ALERT_NOTIFY_SERVICE=<service>` (the part after
   `notify.`, e.g. `phone`) in `/etc/overwatch/hub.env`; optionally `ALERT_MIN_SEVERITY=critical|warn|info` (default
   `warn`). Restart the hub, then use Settings, Phone alerts, Send test notification.

`HA_URL` may be plain `http://` on the LAN, like the printer and scanner; the token then crosses the LAN unencrypted.
That is acceptable only because the token belongs to the non-admin user above.

The hub checks the Attention list every minute, starting 90 seconds after it starts. An item alerts once it has been
present for 3 minutes, so short-lived states (a pod starting, one failed poll) stay quiet. Failed agent-heavy jobs stay on the dashboard
and never alert. Not-ready k3s pods alert per workload
(Deployment, CronJob, ...), because pod names change with every restart or run: a crash loop alerts once. Items due in the same check
go out as one notification: the item itself when alone (tapping it opens its page), otherwise "N items need attention"
opening the Overview. A failed send is retried the next minute; while alerts fail, the hub logs it once, Settings shows
the error and the Overview shows "Phone alerts are failing". An item that clears and comes back within 6 hours does not
alert again; one that escalates (warn to critical) does. Delivery is at least once: a hub restart between a send and its
bookkeeping can repeat one notification. The bookkeeping lives in the `alert_state` table.

## 3D printer

The Print page shows a Prusa printer (MK4, XL, Core One, MINI on Buddy firmware) through PrusaLink: state, the
current job with its preview image, progress, time left and estimated finish, nozzle and bed temperatures, and
the last ten jobs seen to end.

1. On the printer, open Settings, Network, PrusaLink and note the API key (or set one).
2. Set `PRUSALINK_URL=http://<printer>` and `PRUSALINK_API_KEY=<key>` in `/etc/overwatch/hub.env` and restart the
   hub. Allow hub to printer TCP 80.

The hub polls every 30 seconds (also while idle) and only reads. A switched-off printer keeps its last reading ("Off
or unreachable, last seen ...") and raises nothing: being off is normal for both printers, so only a refused request
(HTTP 401/403/404: wrong key or URL) shows as "poll failing". Attention, while the printer answers: an error or
attention state (critical) and a pause longer than 10 minutes (warn). A finished print (info, from the job history,
so a FINISHED state shorter than one poll still counts) stays for two hours or until the next print starts; phone
alerts push it even below the severity threshold. A job that disappears between polls is recorded as finished when it
had reached 99.5 %, otherwise as stopped. PrusaLink has no local camera, so the job's preview image stands in for a photo; it is fetched through
`GET /api/printer3d/thumbnail` so the key never reaches the browser. Printers that only accept a username and
password (HTTP digest) are not supported yet.

## Scanning

The Scan page drives the network scanner over eSCL (AirScan), the same driverless protocol phones use.

1. Allow hub to scanner TCP 80 in the firewall. eSCL here is plain HTTP on the LAN.
2. Set `SCANNER_URL=http://<scanner>/eSCL` (e.g. `http://10.100.220.7/eSCL`) in `/etc/overwatch/hub.env` and restart
   the hub. Unset, the page says scanning is not configured and the API answers 503.

The scanner is often switched off: the page then shows "Off or unreachable" and the Scan button is disabled. The hub
reads the scanner's capabilities (cached 10 minutes), so the form only offers what each source can do; the document
feeder is offered only while paper is loaded. One scan runs at a time; a 600 dpi colour page can take over a minute.
A feeder scan as PDF is one file; as JPEG every page is its own file. A job may have at most 50 pages and 200 MiB.

Scans are kept in `scans/` next to the database (the systemd `StateDirectory`), mode 0600 under random names, for 7
days and at most 500 MB in total, oldest first; this is enforced after each scan and on hub start. Cleanup also runs hourly and before listing or reading scans, and removes stray files without a database row. Delete a scan
from the page to remove it earlier. "Print copy" (copies, and two-sided for multi-page scans) sends a stored scan to the CUPS queue from Printing above
(`PRINT_QUEUE`; 503 without it), so scanner plus printer works as a copier. Scanning, deleting and printing a scan
are written to the audit log.

## Security notes

- Owner routes are deny-by-default: every route needs the owner session unless it is explicitly marked `host`
  (daemon bearer token) or `public` (health, pairing, bootstrap, `/install.sh`).
- `PUBLIC_URL` must be `https://` in production; `install.sh` then only downloads over HTTPS. A non-production
  hub on plain HTTP serves an installer that warns loudly.
- `install.sh` verifies an ed25519 signature over `overwatchd-release-v1\n<version>\n<target>\n<sha256>\n`
  with the release key embedded in the script, so the version and target are bound to the binary.
- The commit heatmap (`GET /api/projects/activity?days=90`) and daily token usage are kept in the hub database;
  the hub's local SQLite file is resolved relative to `apps/hub` in development, whatever the working directory.

## Daemon release signing: trust and recovery

- The signing key exists only as the Forgejo secret `OVERWATCH_RELEASE_SIGNING_KEY`. Signing runs only from
  `release-sign-macos.yml` on `main`, only when the dispatching user equals the repo variable
  `OVERWATCH_RELEASE_ACTOR`, and only over a tag whose `Cargo.toml` version matches.
- **Repo secret `OVERWATCH_RELEASE_READ_TOKEN`:** a read-only token (repository: Read). The signing workflow's
  `prepare` job uses it to download the uploaded binaries, because the CI job token cannot download private
  release assets on this Forgejo. It never holds the signing key.
- **Repo write access equals signing capability.** A user with write access can push a branch or tag containing an
  edited workflow and reach the secret, so the `OVERWATCH_RELEASE_ACTOR` and `main`-only checks are guardrails against
  mistakes, not a boundary against other writers. This is acceptable only while the repo has a single member. Also
  protect the `daemon-v*` tag pattern (repo settings, Branches/Tags, protected tags; unverified that this Forgejo
  version offers it) so only the owner can create release tags.
- Remaining trust root: the owner's Forgejo account and the Mac that builds the macOS binaries (`release-local.sh`
  passes both macOS SHA-256 values as dispatch inputs and the workflow refuses any binary that differs, but the Mac's
  output is signed as built). A compromised owner account or Mac can ship a signed malicious macOS binary.
- The hub's `FORGEJO_TOKEN` MUST be read-only (`read:repository`). A write-capable hub token would let a hub compromise
  upload assets that the signing workflow then signs. For the same reason the hub does not read runner capacity (listing
  runners needs an admin-scoped token); it only reports stuck runs from the runs it already polls.
- Recovery, release without `manifest.json` (a failed swap): re-run `release-local.sh X.Y.Z` (it re-uploads and
  re-dispatches; the workflow rebuilds all four manifest entries from the verified binaries, so it needs no old
  manifest). If the signing workflow cannot run, delete a leftover `manifest.json.new` asset only after confirming
  `manifest.json` exists; the release stays a pre-release (hub ignores it) until the workflow finalises it.
- Recovery, wrong macOS binary uploaded: rerun `release-local.sh` while the release is still a pre-release. A final
  release is never re-signed; bump the version instead.
