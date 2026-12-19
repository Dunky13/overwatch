#!/usr/bin/env bash
# Install or update the Overwatch hub natively on a Debian/Ubuntu LXC (no Docker).
# Run as root from a checkout at /opt/overwatch:  bash /opt/overwatch/deploy/install-hub.sh
# Needs Node 24+ and pnpm (corepack) on PATH; build tools only if better-sqlite3 has no prebuilt binary.
set -euo pipefail

ROOT=/opt/overwatch
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
[ -d "$ROOT/.git" ] || { echo "expected a git checkout at $ROOT" >&2; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' \
  || { echo "Node 24+ required" >&2; exit 1; }

id overwatch >/dev/null 2>&1 || useradd --system --home-dir /var/lib/overwatch --shell /usr/sbin/nologin overwatch

cd "$ROOT"
corepack enable
pnpm install --frozen-lockfile
pnpm --filter @overwatch/hub build
if [ -f apps/web/package.json ]; then pnpm --filter @overwatch/web build; fi

install -d -m 0750 -o root -g overwatch /etc/overwatch
if [ ! -f /etc/overwatch/hub.env ]; then
  install -m 0640 -o root -g overwatch deploy/hub.env.example /etc/overwatch/hub.env
  echo "Created /etc/overwatch/hub.env from the example: fill it in, then re-run." >&2
  exit 1
fi

install -m 0644 deploy/systemd/overwatch-hub.service /etc/systemd/system/overwatch-hub.service
systemctl daemon-reload
systemctl enable overwatch-hub
systemctl restart overwatch-hub
sleep 2
systemctl --no-pager --lines=5 status overwatch-hub
