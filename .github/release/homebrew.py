"""Write the Homebrew formula of a published release to standard output.

    python3 .github/release/homebrew.py v0.1.0-alpha.10 SHA256SUMS

SHA256SUMS is the release's own, with the checksum of the notarized macOS archive.
"""

from pathlib import Path
import re
import sys

REPOSITORY = "https://github.com/ionionascu/coding-agent-inspector"

# The first address is the one for macOS. Homebrew wants one for every system, so an Intel Mac has it
# too, and is told that it needs an Apple chip. Intel and AMD Linux gets the static build, which
# needs no glibc.
FORMULA = """\
class CodingAgentInspector < Formula
  desc "Watch what coding agents do: model calls, tools, subagents, tokens and cost"
  homepage "{repository}"
  url "{macos_url}"
  sha256 "{macos_sha}"
  license "MIT"

  on_macos do
    depends_on arch: :arm64
  end

  on_linux do
    on_arm do
      url "{linux_arm_url}"
      sha256 "{linux_arm_sha}"
    end
    on_intel do
      url "{linux_intel_url}"
      sha256 "{linux_intel_sha}"
    end
  end

  def install
    bin.install "coding-agent-inspector", "session-compare"
    doc.install "THIRD-PARTY.txt"
  end

  def caveats
    <<~EOS
      In your project, run Claude Code or Codex and watch it in your browser:
        coding-agent-inspector claude
        coding-agent-inspector codex

      The inspector keeps running in the background. Stop it, also before an upgrade, with:
        coding-agent-inspector stop
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{{bin}}/coding-agent-inspector --version")
    assert_match version.to_s, shell_output("#{{bin}}/session-compare --version")
  end
end
"""
TARGETS = {
    "macos": "aarch64-apple-darwin",
    "linux_arm": "aarch64-unknown-linux-gnu",
    "linux_intel": "x86_64-unknown-linux-musl",
}


def formula(tag, sums):
    """The formula of release `tag`, whose checksums `sums` lists as `shasum` writes them."""
    if not re.fullmatch(r"v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?", tag):
        raise SystemExit(f"{tag} is not a release tag")
    listed = {}
    for line in sums.splitlines():
        match = re.fullmatch(r"([0-9a-f]{64}) [ *](\S+)", line)
        if not match:
            raise SystemExit(f"not a checksum: {line}")
        listed[match[2]] = match[1]
    values = {"repository": REPOSITORY}
    for name, target in TARGETS.items():
        archive = f"coding-agent-inspector-{tag}-{target}.tar.gz"
        if archive not in listed:
            raise SystemExit(f"SHA256SUMS has no {archive}")
        values[f"{name}_url"] = f"{REPOSITORY}/releases/download/{tag}/{archive}"
        values[f"{name}_sha"] = listed[archive]
    return FORMULA.format(**values)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    sys.stdout.write(formula(sys.argv[1], Path(sys.argv[2]).read_text(encoding="utf-8")))
