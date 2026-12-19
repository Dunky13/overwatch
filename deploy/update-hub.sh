#!/usr/bin/env bash
# Update the Overwatch hub in place: verify the target is signed by an allowed key, fast-forward the checkout,
# then re-run install-hub.sh (install, build, restart; database migrations apply on boot).
#   bash /opt/overwatch/deploy/update-hub.sh             # fast-forward to origin/main
#   bash /opt/overwatch/deploy/update-hub.sh hub-v1.2.3  # check out a tag
#   bash /opt/overwatch/deploy/update-hub.sh latest      # newest hub-v* tag (what the daily timer runs)
# Run as root. The build runs as root, so unsigned or untrusted code is never built:
#   * /etc/overwatch/allowed-signers (default): an ssh allowed-signers file; the commit/tag must be signed by one
#     of those keys (git gpg.format=ssh, `git verify-commit` / `git verify-tag`).
#   * OVERWATCH_GNUPGHOME=/path/to/keyring (default /etc/overwatch/gnupg when it exists): a GnuPG home that holds
#     only the trusted public keys (GPG signatures).
#   * OVERWATCH_ALLOW_UNSIGNED=1: explicit, loud opt-out for a lab hub. Never set it on a production hub.
# Refuses to touch a checkout with local changes.
set -euo pipefail

ROOT=/opt/overwatch
SIGNERS=${OVERWATCH_ALLOWED_SIGNERS:-/etc/overwatch/allowed-signers}
# A GnuPG home at /etc/overwatch/gnupg (only the trusted public keys) is used when present.
if [ -z "${OVERWATCH_GNUPGHOME:-}" ] && [ -d /etc/overwatch/gnupg ]; then OVERWATCH_GNUPGHOME=/etc/overwatch/gnupg; fi
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
cd "$ROOT"
[ -d .git ] || { echo "expected a git checkout at $ROOT" >&2; exit 1; }

if [ -n "$(git status --porcelain)" ]; then
  echo "refusing to update: $ROOT has uncommitted changes" >&2
  git status --short >&2
  exit 1
fi

git fetch --tags --prune origin
# `latest`: the newest hub-v* release tag. Web-UI merges on main are not signed by the owner, so signed
# tags (`git tag -s hub-vX.Y.Z`) are the normal update path; the daily timer uses this mode.
if [ "${1:-}" = latest ]; then
  latest=$(git tag --list 'hub-v*' --sort=-v:refname | head -n1)
  [ -n "$latest" ] || { echo "no hub-v* tags yet: tag a release with git tag -s hub-vX.Y.Z" >&2; exit 1; }
  # The signed tag object names itself; a hub-v* ref pointing at an older signed tag is a rollback attempt.
  named=$(git cat-file tag "refs/tags/$latest" 2>/dev/null | sed -n 's/^tag //p')
  [ "$named" = "$latest" ] || { echo "refusing: ref $latest points at tag object '$named'" >&2; exit 1; }
  set -- "$latest"
fi
if [ $# -ge 1 ]; then
  git rev-parse --verify --quiet "refs/tags/$1" >/dev/null || { echo "no such tag: $1" >&2; exit 1; }
  kind=tag
  ref="refs/tags/$1"
else
  kind=commit
  ref=origin/main
fi
# Pin the exact commit so what is verified is what gets built.
target=$(git rev-parse --verify "$ref^{commit}")

verify() {
  if [ -n "${OVERWATCH_GNUPGHOME:-}" ]; then
    if [ "$kind" = tag ]; then GNUPGHOME=$OVERWATCH_GNUPGHOME git verify-tag "$1"; else GNUPGHOME=$OVERWATCH_GNUPGHOME git verify-commit "$target"; fi
  elif [ -f "$SIGNERS" ]; then
    if [ "$kind" = tag ]; then
      git -c gpg.format=ssh -c "gpg.ssh.allowedSignersFile=$SIGNERS" verify-tag "$1"
    else
      git -c gpg.format=ssh -c "gpg.ssh.allowedSignersFile=$SIGNERS" verify-commit "$target"
    fi
  elif [ "${OVERWATCH_ALLOW_UNSIGNED:-}" = 1 ]; then
    echo "WARNING: OVERWATCH_ALLOW_UNSIGNED=1: building $target WITHOUT signature verification" >&2
  else
    echo "refusing to build unverified code: no $SIGNERS and no OVERWATCH_GNUPGHOME" >&2
    echo "create $SIGNERS (ssh allowed-signers format) or set OVERWATCH_GNUPGHOME to a trusted keyring" >&2
    return 1
  fi
}
verify "${1:-}" || { echo "signature verification FAILED for $ref ($target): not updating" >&2; exit 1; }

if [ "$kind" = tag ]; then
  git checkout --detach "$target"
else
  git checkout main
  git merge --ff-only "$target"
fi
echo "now at $(git rev-parse --short HEAD)"

exec bash "$ROOT/deploy/install-hub.sh"
