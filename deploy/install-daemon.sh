#!/usr/bin/env bash
# Install a prebuilt overwatchd binary, write a config skeleton and a 0600 token file.
# Downloads nothing. Usage:
#   deploy/install-daemon.sh /path/to/overwatchd [--system]
# Env: OVERWATCH_HUB_URL (optional; else mDNS discovery), OVERWATCH_TOKEN (optional; else the daemon pairs),
#      OVERWATCH_USER (system installs: service user, default $SUDO_USER or root),
#      OVERWATCH_EXECUTOR=1 (PVE host: service runs as root, binary and config stay root-owned, executor drop-in installed),
#      OVERWATCH_ROLES (TOML list body, default "workstation"; e.g. '"server", "pve"').
set -euo pipefail

bin="${1:-}"
[ -n "$bin" ] && [ -f "$bin" ] || { echo "usage: $0 /path/to/overwatchd [--system]" >&2; exit 2; }
mode="user"; [ "${2:-}" = "--system" ] && mode="system"

if [ "$mode" = "system" ]; then
  [ "$(id -u)" -eq 0 ] || { echo "--system needs root" >&2; exit 1; }
  dest=/var/lib/overwatchd/bin; cfgdir=/etc/overwatch
else
  dest="$HOME/.local/bin"; cfgdir="$HOME/.config/overwatch"
fi
install -d -m 755 "$dest"
install -m 755 "$bin" "$dest/overwatchd"
# System installs: the service user must own the binary so self-update can replace it.
# Executor hosts run community scripts as root: nothing root executes may be writable by another user.
if [ "$mode" = "system" ] && [ "${OVERWATCH_EXECUTOR:-0}" = "1" ]; then
  export OVERWATCH_USER=root
  chown -R root:root /var/lib/overwatchd; chmod -R go-w /var/lib/overwatchd
elif [ "$mode" = "system" ]; then
  chown -R "${OVERWATCH_USER:-${SUDO_USER:-root}}" /var/lib/overwatchd
fi
install -d -m 700 "$cfgdir"

cfg="$cfgdir/daemon.toml"
if [ ! -e "$cfg" ]; then
  # Subshell: the restrictive umask must not leak into the systemd unit written further down (it was 0600).
  (
  umask 077
  [ -z "${OVERWATCH_HUB_URL:-}" ] || printf 'hub_url = "%s"\n' "$OVERWATCH_HUB_URL" >"$cfg"
  # No hub_url = find the hub via mDNS (_overwatch._tcp); no token = pair with a code the hub's web UI approves.
  cat >>"$cfg" <<EOF
roles = [${OVERWATCH_ROLES:-"workstation"}]

# [intervals]   # seconds; defaults shown in daemon/README.md
# [projects]
# roots = ["~/code"]
# [executor]    # PVE host only; see deploy/systemd/executor.conf.example
# enabled = false
EOF
  )
  echo "wrote $cfg"
else
  echo "kept existing $cfg"
fi

tok="$cfgdir/token"
if [ -n "${OVERWATCH_TOKEN:-}" ] && [ ! -e "$tok" ]; then
  (umask 077; printf '%s\n' "$OVERWATCH_TOKEN" >"$tok")
fi
[ ! -e "$tok" ] || chmod 600 "$tok"
echo "without a token the service pairs on first start: approve its code in the Overwatch web UI (or run: $dest/overwatchd pair)"
if [ "$mode" = "system" ]; then chown -R "${OVERWATCH_USER:-${SUDO_USER:-root}}" "$cfgdir"; fi
if [ "$mode" = "system" ] && [ "${OVERWATCH_EXECUTOR:-0}" = "1" ]; then
  d=/etc/systemd/system/overwatchd.service.d; install -d -m 755 "$d"
  install -m 644 "$(dirname "$0")/systemd/executor.conf.example" "$d/executor.conf"
  echo "installed executor drop-in; set [executor] enabled = true in $cfg"
fi

export OVERWATCH_USER="${OVERWATCH_USER:-${SUDO_USER:-}}"
"$dest/overwatchd" --config "$cfg" once --print >/dev/null && echo "self-test ok"
"$dest/overwatchd" --config "$cfg" install || echo "run: sudo $dest/overwatchd install   (Linux units live in /etc/systemd/system)"
