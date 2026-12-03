#!/bin/bash
# Replace the tested archive only after Apple accepts the signed executable.
set -euo pipefail
archive=$1
scripts=$(cd "$(dirname "$0")" && pwd)
: "${BUILD_CERTIFICATE_BASE64:?Set the signing identity secret}"
: "${APPLE_ID:?Set the notary Apple ID}" "${APPLE_APP_SPECIFIC_PASSWORD:?Set the notary app-specific password}"
umask 077
workspace=$(mktemp -d)
trap 'rm -rf "$workspace"' EXIT
name=coding-agent-inspector
tar -xzpf "$archive" -C "$workspace"
binary="$workspace/$name/$name"
printf '%s' "$BUILD_CERTIFICATE_BASE64" | base64 --decode > "$workspace/identity.p12"
unset BUILD_CERTIFICATE_BASE64
bash "$scripts/sign-macos.sh" "$binary" "$workspace/identity.p12"
unset P12_PASSWORD
zip -q -j "$workspace/submission.zip" "$binary"
xcrun notarytool submit "$workspace/submission.zip" --wait --output-format json \
  --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" \
  | tee "$workspace/result.json"
jq -e '.status == "Accepted"' "$workspace/result.json" >/dev/null
COPYFILE_DISABLE=1 tar -czf "$workspace/release.tar.gz" -C "$workspace" "$name"
mkdir "$workspace/check"
tar -xzf "$workspace/release.tar.gz" -C "$workspace/check"
cmp "$binary" "$workspace/check/$name/$name"
mv "$workspace/release.tar.gz" "$archive"
