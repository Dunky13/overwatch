#!/usr/bin/env bash
# Verify release signatures exactly like install.sh: ed25519 over
# `overwatchd-release-v1\n<version>\n<target>\n<sha256>\n`.
#   usage: verify-release.sh <dir> <version> <release-pubkey.txt> <target>...
# <dir> holds overwatchd-<target> and overwatchd-<target>.sig. Exits non-zero on the first failure.
set -euo pipefail
die() { echo "verify-release: $*" >&2; exit 1; }
[ $# -ge 4 ] || die "usage: $0 <dir> <version> <pubkey-file> <target>..."
dir="$1"; version="$2"; pubfile="$3"; shift 3
OPENSSL="${OPENSSL:-openssl}"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
tr -d '[:space:]' < "$pubfile" | "$OPENSSL" base64 -d -A > "$tmp/pub.raw"
[ "$(wc -c < "$tmp/pub.raw" | tr -d ' ')" = 32 ] || die "$pubfile is not a base64 32-byte key"
{ printf '\060\052\060\005\006\003\053\145\160\003\041\000'; cat "$tmp/pub.raw"; } > "$tmp/pub.der"
"$OPENSSL" pkey -pubin -inform DER -in "$tmp/pub.der" -out "$tmp/pub.pem" 2>/dev/null || die "openssl cannot read the key"
for t in "$@"; do
  f="$dir/overwatchd-$t"
  [ -f "$f" ] && [ -f "$f.sig" ] || die "missing overwatchd-$t or its .sig"
  sha="$("$OPENSSL" dgst -sha256 -r "$f" | cut -d' ' -f1)"
  printf 'overwatchd-release-v1\n%s\n%s\n%s\n' "$version" "$t" "$sha" > "$tmp/st"
  "$OPENSSL" base64 -d -A < "$f.sig" > "$tmp/sig"
  "$OPENSSL" pkeyutl -verify -pubin -inkey "$tmp/pub.pem" -rawin -in "$tmp/st" -sigfile "$tmp/sig" >/dev/null 2>&1 \
    || die "BAD signature for overwatchd-$t"
  echo "verified overwatchd-$t"
done
