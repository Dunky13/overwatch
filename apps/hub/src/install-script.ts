import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

// 32 raw bytes, standard base64 with padding.
const PubKey = z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "expected a base64 ed25519 public key (32 bytes)");
// Goes into a single-quoted shell string: only plain URL characters, no quotes, spaces or newlines.
const HubUrl = z
  .string()
  .regex(
    /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~/-]*)?$/,
    "PUBLIC_URL has characters that are unsafe in the installer",
  );

export function readPublicKey(path: string): string | null {
  return existsSync(path) ? PubKey.parse(readFileSync(path, "utf8").trim()) : null;
}

// "@D@{" stands for a literal shell "${" (which a template literal would interpolate).
const TEMPLATE = String.raw`#!/bin/sh
# Overwatch daemon installer, served by @@HUB_URL@@
#   curl -fsSL @@HUB_URL@@/install.sh | sh
#   curl -fsSL @@HUB_URL@@/install.sh | sh -s -- --roles pi,k3s
# Downloads the signed daemon from the hub and verifies the ed25519 release signature before installing.
# The signature covers "overwatchd-release-v1\n<version>\n<target>\n<sha256>\n", so the binary, its version and
# its target are all bound to the release key embedded below.
set -eu

HUB_URL='@@HUB_URL@@'
PUBKEY_B64='@@PUBKEY@@'
PROTO='@@PROTO@@'
ROLES=''

die() { printf 'overwatch install: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --roles) [ $# -ge 2 ] || die "--roles needs a value"; ROLES=$2; shift 2 ;;
    --roles=*) ROLES=@D@{1#--roles=}; shift ;;
    -h|--help) printf 'usage: install.sh [--roles pi,k3s]\n'; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done
case "$ROLES" in
  *[!a-z0-9,]*) die "--roles may only contain lowercase letters, digits and commas" ;;
esac

case "$PROTO" in
  '=https') ;;
  *) printf 'WARNING: this hub is served over plain HTTP (%s). Anyone on the path can read the pairing traffic.\n' "$HUB_URL" >&2
     printf 'WARNING: the binary is still checked against the embedded release key, but use HTTPS in production.\n' >&2 ;;
esac

OPENSSL=@D@{OPENSSL:-openssl}
for tool in curl uname mktemp grep tr "$OPENSSL"; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done

case "$(uname -s)" in
  Linux) os_part=unknown-linux-musl ;;
  Darwin) os_part=apple-darwin ;;
  *) die "unsupported OS: $(uname -s)" ;;
esac
case "$(uname -m)" in
  x86_64|amd64) cpu=x86_64 ;;
  aarch64|arm64) cpu=aarch64 ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac
target="$cpu-$os_part"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM HUP

fetch() { curl -fsSL --proto "$PROTO" "$@" || die "download failed: $1"; }
fetch "$HUB_URL/api/daemon/v1/bootstrap/$target" -D "$tmp/headers" -o "$tmp/overwatchd"
fetch "$HUB_URL/api/daemon/v1/bootstrap/$target.sig" -o "$tmp/sig.b64"

# The version this binary was released as (covered by the signature, so a wrong value fails verification).
version=$(grep -i '^x-overwatch-version:' "$tmp/headers" | tail -n 1 | cut -d: -f2 | tr -d ' \r\n')
case "$version" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) die "the hub did not report a release version" ;;
esac
case "$version" in
  *[!0-9.]*) die "malformed release version" ;;
esac

if command -v sha256sum >/dev/null 2>&1; then
  sha=$(sha256sum "$tmp/overwatchd" | cut -d' ' -f1)
elif command -v shasum >/dev/null 2>&1; then
  sha=$(shasum -a 256 "$tmp/overwatchd" | cut -d' ' -f1)
else
  die "sha256sum or shasum is required"
fi
printf 'overwatchd-release-v1\n%s\n%s\n%s\n' "$version" "$target" "$sha" > "$tmp/statement"

# ed25519 verification against the release key embedded above (raw 32 bytes -> SPKI DER -> PEM). Never skipped.
printf '%s' "$PUBKEY_B64" | "$OPENSSL" base64 -d -A > "$tmp/pub.raw"
{ printf '\060\052\060\005\006\003\053\145\160\003\041\000'; cat "$tmp/pub.raw"; } > "$tmp/pub.der"
"$OPENSSL" pkey -pubin -inform DER -in "$tmp/pub.der" -out "$tmp/pub.pem" 2>/dev/null \
  || die "$OPENSSL cannot read ed25519 keys (macOS ships LibreSSL): install OpenSSL 3 (brew install openssl) and re-run with OPENSSL=/opt/homebrew/opt/openssl/bin/openssl"
"$OPENSSL" pkeyutl -help 2>&1 | grep -q -- '-rawin' \
  || die "$OPENSSL does not support 'pkeyutl -rawin' (macOS ships LibreSSL): install OpenSSL 3 (brew install openssl) and re-run with OPENSSL=/opt/homebrew/opt/openssl/bin/openssl"
"$OPENSSL" base64 -d -A < "$tmp/sig.b64" > "$tmp/sig.bin"
"$OPENSSL" pkeyutl -verify -pubin -inkey "$tmp/pub.pem" -rawin -in "$tmp/statement" -sigfile "$tmp/sig.bin" >/dev/null 2>&1 \
  || die "signature verification FAILED for $target $version: refusing to install"
printf 'verified overwatchd %s for %s (ed25519 over version, target and sha256)\n' "$version" "$target"

chmod 0755 "$tmp/overwatchd"
if [ -n "$ROLES" ]; then
  "$tmp/overwatchd" install --hub "$HUB_URL" --roles "$ROLES" --start
else
  "$tmp/overwatchd" install --hub "$HUB_URL" --start
fi
`;

export function renderInstallScript(publicUrl: string, pubkeyB64: string, opts: { insecure: boolean }): string {
  const url = HubUrl.parse(publicUrl);
  const https = url.startsWith("https://");
  if (!https && !opts.insecure) throw new Error("refusing to template an installer for a non-https hub in production");
  const out = TEMPLATE.replaceAll("@@HUB_URL@@", url)
    .replaceAll("@@PUBKEY@@", PubKey.parse(pubkeyB64))
    .replaceAll("@@PROTO@@", https ? "=https" : "=https,http")
    .replaceAll("@D@{", "${");
  if (out.includes("@@")) throw new Error("unresolved placeholder in install script");
  return out;
}
