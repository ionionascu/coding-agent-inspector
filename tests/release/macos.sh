#!/bin/bash
# Exercise release packaging with synthetic credentials and an offline notary.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)

# Actions logs print each step's environment and mask only secrets, so a public
# repository may take nothing but the Developer ID team from variables.
workflow="$repo/.github/workflows/release.yml"
# shellcheck disable=SC2016 # Match the workflow expression literally.
grep -qxF '          APPLE_ID: ${{ secrets.APPLE_ID }}' "$workflow"
if grep -oE '\$\{\{ *vars\.[A-Za-z0-9_]+' "$workflow" | grep -vqE 'vars\.APPLE_TEAM_ID$'; then
  echo "release.yml must read only APPLE_TEAM_ID from variables" >&2
  exit 1
fi

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
mkdir -p bin input/coding-agent-inspector
printf 'original binary\n' > input/coding-agent-inspector/coding-agent-inspector
chmod +x input/coding-agent-inspector/coding-agent-inspector
echo 'project license' > input/coding-agent-inspector/LICENSE
tar -czf original.tar.gz -C input coding-agent-inspector
cat > bin/security <<'SH'
#!/bin/bash
if [[ $1 == find-identity ]]; then
  echo '  1) 1234567890123456789012345678901234567890 "Developer ID Application: Example (TESTTEAM01)"'
fi
SH
cat > bin/codesign <<'SH'
#!/bin/bash
set -eu
if [[ $1 == --force ]]; then
  [[ " $* " == *' --options runtime '* && " $* " == *' --timestamp '* && " $* " == *' --sign 1234567890123456789012345678901234567890 '* ]] || exit 1
  echo 'signed binary' > "${!#}"
else
  [[ $1 == --verify && $(cat "${!#}") == 'signed binary' ]]
fi
SH
cat > bin/xcrun <<'SH'
#!/bin/bash
set -eu
[[ $1 == notarytool && $2 == submit && " $* " == *' --wait '* ]] || exit 1
[[ $(unzip -p "$3" coding-agent-inspector) == 'signed binary' ]] || exit 1
printf '{"status":"%s"}\n' "$NOTARY_STATUS"
exit "${NOTARY_EXIT:-0}"
SH
chmod +x bin/*
export PATH="$scratch/bin:$PATH" RUNNER_TEMP="$scratch"
export APPLE_TEAM_ID=TESTTEAM01 APPLE_ID=ci@example.invalid P12_PASSWORD=test
export BUILD_CERTIFICATE_BASE64=dGVzdA== APPLE_APP_SPECIFIC_PASSWORD=test
run_release() { bash "$repo/.github/release/prepare-macos.sh" "$scratch/release.tar.gz"; }

for scenario in accepted rejected service-error missing-password wrong-team; do
  cp original.tar.gz release.tar.gz
  case "$scenario" in
    accepted)
      NOTARY_STATUS=Accepted run_release
      python3 - <<'PY'
import tarfile
with tarfile.open("release.tar.gz") as archive:
    for member in archive:
        assert (member.uid, member.gid, member.uname, member.gname) == (0, 0, "root", "wheel"), member.name
PY
      mkdir extracted
      tar -xzf release.tar.gz -C extracted
      test -x extracted/coding-agent-inspector/coding-agent-inspector
      test "$(cat extracted/coding-agent-inspector/coding-agent-inspector)" = 'signed binary'
      cmp input/coding-agent-inspector/LICENSE extracted/coding-agent-inspector/LICENSE
      ;;
    rejected)
      if NOTARY_STATUS=Invalid run_release; then exit 1; fi ;;
    service-error)
      if NOTARY_EXIT=1 NOTARY_STATUS=Accepted run_release; then exit 1; fi ;;
    missing-password)
      if APPLE_APP_SPECIFIC_PASSWORD='' NOTARY_STATUS=Accepted run_release; then exit 1; fi ;;
    wrong-team)
      if APPLE_TEAM_ID=OTHERTEAM0 NOTARY_STATUS=Accepted run_release; then exit 1; fi ;;
  esac
  if [[ $scenario != accepted ]]; then cmp original.tar.gz release.tar.gz; fi
done
