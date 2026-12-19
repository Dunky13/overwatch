#!/usr/bin/env bash
# Owner-run on a Mac, after CI published the pre-release for tag daemon-v<version>:
# builds the two macOS binaries, uploads them UNSIGNED with macos.sha256, and dispatches release-sign-macos.yml,
# which signs them in Forgejo. No signing key is needed here.
#   usage: release-local.sh <version>
#   env:   FORGEJO_TOKEN or FORGEJO_TOKEN_FILE   token with repo write (never printed)
#          FORGEJO_URL (default https://git.example.net)  REPO (default Projects/overwatch)
set -euo pipefail
die() { echo "release-local: $*" >&2; exit 1; }

[ $# -eq 1 ] && [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "usage: $0 <x.y.z>"
version="$1"
tag="daemon-v$version"
cd "$(dirname "$0")/.."
for c in cargo rustup jq curl shasum git; do command -v "$c" >/dev/null || die "missing $c"; done

cargo_version="$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)"
[ "$cargo_version" = "$version" ] || die "Cargo.toml version $cargo_version != $version"
git rev-parse -q --verify "refs/tags/$tag^{commit}" >/dev/null || die "tag $tag not found locally (git fetch --tags)"
[ "$(git rev-parse HEAD)" = "$(git rev-parse "refs/tags/$tag^{commit}")" ] || die "HEAD is not at $tag (git checkout $tag)"
[ -z "$(git status --porcelain --untracked-files=no)" ] || die "working tree has uncommitted changes"

if [ -n "${FORGEJO_TOKEN_FILE:-}" ]; then FORGEJO_TOKEN="$(tr -d '[:space:]' < "$FORGEJO_TOKEN_FILE")"; fi
: "${FORGEJO_TOKEN:?set FORGEJO_TOKEN or FORGEJO_TOKEN_FILE}"
base="${FORGEJO_URL:-https://git.example.net}"
repo="${REPO:-Projects/overwatch}"
api="$base/api/v1/repos/$repo"

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
# Token goes through a private header file so it never appears in argv.
umask 077
printf 'Authorization: token %s\n' "$FORGEJO_TOKEN" > "$tmp/hdr"
unset FORGEJO_TOKEN
call() { curl -fsS -H "@$tmp/hdr" "$@"; }

rel="$(call "$api/releases/tags/$tag")" || die "release $tag not found: let the CI tag run finish first"
[ "$(jq -r .prerelease <<<"$rel")" = true ] || die "release $tag is already final"
id="$(jq -r .id <<<"$rel")"

mkdir "$tmp/out"
for t in aarch64-apple-darwin x86_64-apple-darwin; do
  rustup target add "$t" >/dev/null
  cargo build --locked --release --target "$t"
  cp "target/$t/release/overwatchd" "$tmp/out/overwatchd-$t"
done
(cd "$tmp/out" && shasum -a 256 overwatchd-* > macos.sha256 && cat macos.sha256)

# Replace any earlier upload of the same name (re-runs).
for f in "$tmp"/out/*; do
  n="$(basename "$f")"
  old="$(jq -r --arg n "$n" '.assets[]|select(.name==$n).id' <<<"$rel")"
  [ -z "$old" ] || call -X DELETE "$api/releases/$id/assets/$old"
  call -X POST "$api/releases/$id/assets?name=$n" -F "attachment=@$f" >/dev/null
  echo "uploaded $n"
done

sha_of() { awk -v f="overwatchd-$1" '$2==f{print $1}' "$tmp/out/macos.sha256"; }
call -X POST -H 'Content-Type: application/json' \
  -d "$(jq -n --arg r main --arg v "$version" --arg a "$(sha_of aarch64-apple-darwin)" --arg x "$(sha_of x86_64-apple-darwin)" \
    '{ref:$r,inputs:{version:$v,sha256_aarch64_apple_darwin:$a,sha256_x86_64_apple_darwin:$x}}')" \
  "$api/actions/workflows/release-sign-macos.yml/dispatches" >/dev/null
echo "dispatched release-sign-macos.yml for $tag; watch $base/$repo/actions"
