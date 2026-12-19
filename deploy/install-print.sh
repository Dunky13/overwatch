#!/usr/bin/env bash
# Install CUPS next to the hub and create the queue the Print page submits to.
# Run as root on the hub LXC, with the printer switched on (the driver is read from the printer):
#   bash /opt/overwatch/deploy/install-print.sh hp ipp://10.100.220.7/ipp/print
# Then set PRINT_QUEUE=hp in /etc/overwatch/hub.env and restart overwatch-hub. Safe to re-run.
set -euo pipefail

USAGE="usage: install-print.sh <queue> <ipp-uri>"
QUEUE=${1:?$USAGE}
URI=${2:?$USAGE}
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
[[ $QUEUE =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { echo "queue name must match [A-Za-z0-9_-]{1,64}" >&2; exit 1; }
[[ $URI =~ ^ipps?://([A-Za-z0-9.-]+)(:([0-9]{1,5}))?(/[A-Za-z0-9._~/-]*)?$ ]] \
  || { echo "expected ipp[s]://<host or IPv4>[:port]/<path>" >&2; exit 1; }
HOST=${BASH_REMATCH[1]}
PORT=${BASH_REMATCH[3]:-631}

# Fail before touching CUPS: a switched-off printer would leave a half-created queue behind.
timeout 5 bash -c '</dev/tcp/$1/$2' _ "$HOST" "$PORT" 2>/dev/null \
  || { echo "cannot reach $HOST:$PORT: switch the printer on and check the firewall allows this host to it" >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
# No recommends: skips cups-browsed and avahi; the hub is the only client. cups-bsd provides lpq.
apt-get install -y -qq --no-install-recommends cups cups-client cups-bsd cups-filters
systemctl enable --now cups

# Local only. MaxJobTime 0: a job waits for a switched-off printer instead of being cancelled after 3 hours.
cupsctl --no-share-printers --no-remote-admin --no-remote-any MaxJobTime=0
# cupsctl restarts cupsd; lpadmin answers "Service Unavailable" until the scheduler is back.
for _ in $(seq 1 30); do LANG=C lpstat -r 2>/dev/null | grep -q "is running" && break; sleep 1; done
LANG=C lpstat -r | grep -q "is running" || { echo "cupsd did not come back after cupsctl" >&2; exit 1; }
# retry-current-job: if the backend ever gives up, retry instead of stopping the queue.
lpadmin -p "$QUEUE" -E -v "$URI" -m everywhere -o printer-error-policy=retry-current-job -o printer-is-shared=false
LANG=C lpstat -l -p "$QUEUE"
echo "Queue $QUEUE ready. Set PRINT_QUEUE=$QUEUE in /etc/overwatch/hub.env, then: systemctl restart overwatch-hub"
