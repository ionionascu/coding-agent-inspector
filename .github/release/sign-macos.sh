#!/bin/bash
# Sign a Mach-O executable with a Developer ID identity from an encrypted PKCS#12.
set -euo pipefail
binary=$1
identity_file=$2
: "${APPLE_TEAM_ID:?Set the Developer ID team}" "${P12_PASSWORD:?Set the PKCS#12 password}"
umask 077
workspace=$(mktemp -d)
keychain="$workspace/signing.keychain-db"
trap 'security delete-keychain "$keychain" >/dev/null 2>&1 || true; rm -rf "$workspace"' EXIT
keychain_password=$(openssl rand -hex 32)
security create-keychain -p "$keychain_password" "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$identity_file" -k "$keychain" -P "$P12_PASSWORD" -T /usr/bin/codesign
unset P12_PASSWORD
security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$keychain" >/dev/null

identity=$(security find-identity -v -p codesigning "$keychain" |
  awk -v team="$APPLE_TEAM_ID" 'index($0, "\"Developer ID Application: ") && index($0, " (" team ")\"") {print $2}')
if ! [[ $identity =~ ^[[:xdigit:]]{40}$ ]]; then
  echo "Expected one valid Developer ID Application identity for team $APPLE_TEAM_ID. Export the certificate and its private key together." >&2
  exit 1
fi
codesign --force --options runtime --timestamp --keychain "$keychain" --sign "$identity" "$binary"
codesign --verify --strict --verbose=2 "$binary"
