# Publishing Coding Agent Inspector

These settings assume a personal public repository at `ionionascu/coding-agent-inspector`, with Ion as the only account with upstream write or admin access. Public users can fork, open pull requests and file issues with read access. A repository writer can also create a release through GitHub's UI or API, outside the workflow. Keep this in mind when granting write access or installing apps with **Contents: write**. [GitHub release permissions](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository).

## Before the first tag

1. **Review the initial snapshot.** Check the complete staged file list with `git diff --cached --name-only` and the actual staged changes with `git diff --cached`. Include the new workflows, packaging script, both launchers, notices template and docs. The MIT grant in `LICENSE` and the Cargo manifest already name the license. Confirm that you have rights to distribute the sources, screenshots and demo GIF, and that the author details are what you want public. Exclude captures, raw bodies, local Claude settings and secrets. The default `data/`, `.claude/`, `.env` and `target/` paths are ignored. Check any custom capture paths too.
2. **Bootstrap the repository.** Create an empty personal repository with the name above. Use the reviewed initial commit as the first `main`. With an existing private repository, review everything in its history before changing visibility. Set the default branch to `main`, enable **Issues** under **Settings → General**, and keep public interaction limits off for ordinary contributors. Public repositories can be forked. Enable Actions and wait for the initial CI run so GitHub offers its check name in the ruleset picker.
3. **Protect CI.** These workflows use GitHub-hosted runners. Under **Settings → Actions → General**, allow the GitHub-owned actions used here, select read-only default workflow permissions, and leave **Allow GitHub Actions to create and approve pull requests** unchecked. Choose **Require approval for all external contributors** for public fork workflows. Inspect workflow changes before allowing a run. Approval to run tests and approval to merge are separate actions. [Actions settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository).
4. **Protect the branch.** Under **Settings → Rules → Rulesets**, create the two active branch rulesets below. Select the `main` branch in each. Rulesets layer, so the checks in the first still apply when you use the limited bypass in the second. [GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets).
5. **Protect tags.** Create two active **tag** rulesets targeting **all tags**. In the first, enable **Restrict creations** and add only **Repository admin** to its bypass list (always allow). In the second, enable **Restrict updates** and **Restrict deletions**, and leave its bypass list empty. You can create a tag deliberately. An existing tag stays fixed, including before the release is published. [Creating rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository).
6. **Gate publishing.** Create the environment named exactly `release` under **Settings → Environments**. Add only `@ionionascu` as a **Required reviewer**. Leave **Prevent self-review** off so you can approve a tag you pushed. Disable administrator bypass of environment protection rules. Under **Deployment branches and tags**, choose **Selected branches and tags** and add only the **tag** pattern `v*`. Configure this before pushing the first tag. GitHub can automatically create an unknown environment without reviewer protection. Under **Settings → General → Releases**, enable **release immutability** before publishing. [Environment protection](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) · [Release immutability](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/establish-provenance-and-integrity/prevent-release-changes).
7. **Enable security reporting and alerts.** Under the repository's security settings, enable private vulnerability reporting, Dependabot alerts and security updates, secret scanning and push protection. The checked-in Dependabot configuration also proposes weekly Cargo and Actions updates through PRs. [GitHub security settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-security-and-analysis-settings-for-your-repository).

| Active ruleset for `main` | Settings | Bypass list |
| --- | --- | --- |
| Pull requests and CI | Require a pull request before merging (0 approvals in this rule), resolved conversations, and the **CI passed** status check from **GitHub Actions**. Require branches to be up to date. Block force pushes and restrict deletions. | Empty |
| Owner review | Require a pull request, one approving review, **Require review from Code Owners**, and dismiss stale approvals when new commits are pushed. | **Repository admin → For pull requests only** |

The catch-all in `.github/CODEOWNERS` includes the workflows and CODEOWNERS itself. Approve contributor PRs after their final changes. GitHub prevents authors from approving their own PRs. For your own PR, use your PR-only bypass of the **Owner review** rule to record your decision to merge after **CI passed**. Keep yourself as the sole admin for this setup. [Code owners](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners).

## Cut a release

1. Update the Cargo package version and lockfile in a PR. Merge it after review and CI. Decide on the exact reviewed commit.
2. From a clean checkout, fetch upstream and inspect the commit and its package version. For the current alpha, the commands below tag the fetched `origin/main`. Use the exact commit SHA instead if releasing an earlier reviewed commit on `main`.

   ```sh
   git fetch origin main
   git show --no-patch origin/main
   git show origin/main:Cargo.toml
   git tag -a v0.1.0-alpha.10 origin/main -m "Coding Agent Inspector 0.1.0-alpha.10"
   git push origin refs/tags/v0.1.0-alpha.10
   ```

3. Open **Actions → Release**. The workflow checks that you created a protected tag, that the tagged commit is on `main`, and that the tag equals `v` plus the Cargo version. It reruns CI at that commit. Review the run, the five native build results and their downloadable archives (each holds the inspector and `session-compare`, and was unpacked and tried), then approve **Review deployments → release**. Only the draft job receives a token with repository write permission. It holds no Apple credentials and signs nothing. It creates a **draft** release with the Windows and Linux archives and their `SHA256SUMS`, without the macOS archive. Alpha, beta and other prerelease versions get GitHub's **Pre-release** label. The tested, unsigned macOS archive stays in the run's `binary-aarch64-apple-darwin` artifact for seven days. A failed build or a rejected deployment creates no draft. If a failure leaves a draft behind, inspect and discard it before retrying the job for the same tag.
4. On your Mac, sign and notarize that tested macOS archive, add it to the draft and replace `SHA256SUMS` with checksums of all five archives. See [macOS signing](#macos-signing) for the credentials. Run this in Bash from a clean checkout of the tag:

   ```bash
   set -euo pipefail
   tag=v0.1.0-alpha.10 repo=ionionascu/coding-agent-inspector checkout=$(pwd -P)
   archive="coding-agent-inspector-$tag-aarch64-apple-darwin.tar.gz"
   run=$(gh run list --repo "$repo" --workflow release.yml --branch "$tag" --status success --limit 1 --json databaseId -q '.[0].databaseId')
   cd "$(mktemp -d)"
   gh run download "$run" --repo "$repo" --name binary-aarch64-apple-darwin
   gh release download "$tag" --repo "$repo"
   shasum -a 256 -c SHA256SUMS
   BUILD_CERTIFICATE_BASE64=$(base64 -i "$IDENTITY_P12") bash "$checkout/.github/release/prepare-macos.sh" "$archive"
   shasum -a 256 coding-agent-inspector-"$tag"-* > SHA256SUMS
   gh release upload "$tag" --repo "$repo" --clobber "$archive" SHA256SUMS
   ```

   `prepare-macos.sh` signs both executables, the inspector and `session-compare`, in a temporary keychain, submits a ZIP of them to Apple and repacks the archive only after Apple accepts it. Otherwise it leaves the archive untouched and fails.
5. Check the draft for all five archives and `SHA256SUMS`, edit its notes (say how the macOS download was signed and notarized), then publish it with `gh release edit "$tag" --repo "$repo" --draft=false`. Release immutability fixes the assets once published, so fixes get a new version and tag. [GitHub CLI release behavior](https://cli.github.com/manual/gh_release_create).

6. Update the Homebrew formula, from the published release and a clean checkout of its tag. This needs the [tap](#homebrew-tap):

   ```bash
   set -euo pipefail
   tag=v0.1.0-alpha.10 repo=ionionascu/coding-agent-inspector checkout=$(pwd -P)
   cd "$(mktemp -d)"
   gh release download "$tag" --repo "$repo" --pattern SHA256SUMS
   gh repo clone ionionascu/homebrew-tap
   mkdir -p homebrew-tap/Formula
   python3 "$checkout/.github/release/homebrew.py" "$tag" SHA256SUMS > homebrew-tap/Formula/coding-agent-inspector.rb
   git -C homebrew-tap add Formula
   git -C homebrew-tap diff --cached
   ```

   Read the diff, then commit and push it in `homebrew-tap`. Check it with `brew update`, `brew install ionionascu/tap/coding-agent-inspector` and `brew test ionionascu/tap/coding-agent-inspector`. The formula needs `session-compare` in the archives, so 0.1.0-alpha.9 and earlier can't be installed this way.

## Homebrew tap

`brew install ionionascu/tap/coding-agent-inspector` reads the formula from a repository of its own, `ionionascu/homebrew-tap`. Create it once, public, with a README, and protect its `main` as here: whoever can push to it decides what users install. The formula names the published archives and their checksums, so nothing is built or signed again. [Homebrew taps](https://docs.brew.sh/How-to-Create-and-Maintain-a-Tap).

## macOS signing

The release workflow and the `release` environment need no Apple credentials, so keep none in GitHub. The signing step in [Cut a release](#cut-a-release) reads these from your shell:

| Variable | Contents |
| --- | --- |
| `IDENTITY_P12` | The path of a password-protected PKCS#12 export containing the team's Developer ID Application certificate **and its private key**. In Keychain Access, export the identity from **My Certificates**. |
| `P12_PASSWORD` | The export password for that PKCS#12 file. |
| `APPLE_TEAM_ID` | The Developer ID team. |
| `APPLE_ID` | The email address of the Apple Account used for notarization. |
| `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password generated for the notarization service under **Apple Account → Sign-In and Security → App-Specific Passwords**. |

The notary service publishes the ticket online for Gatekeeper. Branch, pull request and release builds run without signing credentials. Windows downloads are unsigned. [Apple's notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow/)

## Build a signed Apple Silicon release locally

Use this instead of step 4 of [Cut a release](#cut-a-release) only when the tested macOS archive from the release run can't be used, for example after its artifact expired. Start in a clean checkout of the release tag. Obtain `THIRD-PARTY.txt` from the successful CI run for that commit and place it in `target/notices/`. Set `IDENTITY_P12` to the path of the exported signing identity and supply `APPLE_TEAM_ID` and `P12_PASSWORD` to the signing step.

Run the following in Bash. The compiler flags replace the home and checkout prefixes in embedded source paths. The unit separator keeps paths containing spaces intact.

```bash
set -euo pipefail
target=aarch64-apple-darwin
programs=(coding-agent-inspector session-compare)
CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$HOME=~"$'\x1f'"--remap-path-prefix=$(pwd -P)=." \
  cargo +stable build --locked --release --target "$target"
for program in "${programs[@]}"; do
  bash .github/release/sign-macos.sh "target/$target/release/$program" "$IDENTITY_P12"
done
unset P12_PASSWORD
python3 .github/release/package.py "$target"
```

The packager writes and verifies `root:wheel` (UID and GID zero) on every macOS tar entry. Check the signed executables inside the final archive for local paths and generate the checksum from those exact bytes.

```bash
tag=$(git describe --tags --exact-match HEAD)
archive="coding-agent-inspector-$tag-$target.tar.gz"
python3 - "target/dist/$archive" <<'PY'
import os, pathlib, sys, tarfile
with tarfile.open(sys.argv[1]) as archive:
    binaries = {name: archive.extractfile(f"coding-agent-inspector/{name}").read()
                for name in ("coding-agent-inspector", "session-compare")}
for name, binary in binaries.items():
    for path in (pathlib.Path.home(), pathlib.Path.cwd()):
        if os.fsencode(str(path) + "/") in binary:
            raise SystemExit(f"Local path found in {name}: {path}")
PY
(cd target/dist && shasum -a 256 "$archive" > SHA256SUMS && shasum -a 256 -c SHA256SUMS)
```

Label the GitHub prerelease as locally built and state whether Apple notarized it. Upload the verified archive and its checksum before publishing. An already-published immutable release needs a new version and tag for corrected assets. [GitHub immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)
