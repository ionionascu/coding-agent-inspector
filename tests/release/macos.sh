#!/bin/bash
# Exercise release packaging with synthetic credentials and an offline notary.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)

# The maintainer signs and notarizes the macOS download locally, so the release
# workflow must hold no Apple credentials, sign nothing and only draft a release
# that the maintainer publishes after adding the notarized archive.
workflow="$repo/.github/workflows/release.yml"
if grep -nE 'secrets\.|vars\.|APPLE_|P12|codesign|notarytool|(prepare|sign)-macos' "$workflow"; then
  echo "release.yml must not sign, notarize or read signing credentials" >&2
  exit 1
fi
grep -qE '^ +gh release create .* --draft( |$)' "$workflow"
if grep -nE '^ +"[^"]*aarch64-apple-darwin\.tar\.gz"$' "$workflow"; then
  echo "release.yml must not upload the unsigned macOS archive" >&2
  exit 1
fi

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
mkdir -p bin input/coding-agent-inspector
for program in coding-agent-inspector session-compare; do
  echo "original $program" > "input/coding-agent-inspector/$program"
  chmod +x "input/coding-agent-inspector/$program"
done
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
  echo "signed $(basename "${!#}")" > "${!#}"
else
  [[ $1 == --verify && $(cat "${!#}") == "signed $(basename "${!#}")" ]]
fi
SH
cat > bin/xcrun <<'SH'
#!/bin/bash
set -eu
[[ $1 == notarytool && $2 == submit && " $* " == *' --wait '* ]] || exit 1
for program in coding-agent-inspector session-compare; do
  [[ $(unzip -p "$3" "$program") == "signed $program" ]] || exit 1
done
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
      for program in coding-agent-inspector session-compare; do
        test -x "extracted/coding-agent-inspector/$program"
        test "$(cat "extracted/coding-agent-inspector/$program")" = "signed $program"
      done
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
