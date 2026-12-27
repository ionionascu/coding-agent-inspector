"""The Homebrew formula written for a release, from synthetic checksums. Needs no Homebrew."""

from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[2] / ".github/release/homebrew.py"
TAG = "v1.2.3-alpha.10"
TARGETS = ["aarch64-apple-darwin.tar.gz", "aarch64-unknown-linux-gnu.tar.gz", "x86_64-pc-windows-msvc.zip",
           "x86_64-unknown-linux-gnu.tar.gz", "x86_64-unknown-linux-musl.tar.gz"]
SUMS = {target: str(i) * 64 for i, target in enumerate(TARGETS, 1)}


def write(tag, sums):
    with tempfile.TemporaryDirectory() as folder:
        file = Path(folder) / "SHA256SUMS"
        file.write_text(sums, encoding="utf-8")
        return subprocess.run([sys.executable, SCRIPT, tag, file], capture_output=True, text=True)


def lines(sums):
    return "".join(f"{sha}  coding-agent-inspector-{TAG}-{target}\n" for target, sha in sums.items())


class Formula(unittest.TestCase):
    def test_each_system_gets_its_archive_with_the_checksum_of_that_archive(self):
        done = write(TAG, lines(SUMS))
        self.assertEqual(done.returncode, 0, done.stderr)
        pairs = re.findall(r'url "([^"]+)"\s+sha256 "([^"]+)"', done.stdout)
        base = f"https://github.com/ionionascu/coding-agent-inspector/releases/download/{TAG}/coding-agent-inspector-{TAG}-"
        want = ["aarch64-apple-darwin.tar.gz", "aarch64-unknown-linux-gnu.tar.gz", "x86_64-unknown-linux-musl.tar.gz"]
        self.assertEqual(pairs, [(base + target, SUMS[target]) for target in want])
        if shutil.which("ruby"):
            subprocess.run(["ruby", "-c"], input=done.stdout, text=True, check=True, capture_output=True)

    def test_a_release_without_the_macos_archive_yet_gets_no_formula(self):
        done = write(TAG, lines({t: s for t, s in SUMS.items() if "apple" not in t}))
        self.assertNotEqual(done.returncode, 0)
        self.assertEqual(done.stdout, "")
        self.assertIn("aarch64-apple-darwin", done.stderr)

    def test_checksums_of_another_release_or_none_are_refused(self):
        for tag, sums in [("v1.2.3", lines(SUMS)), ("1.2.3-alpha.10", lines(SUMS)), (TAG, "<html>\n"), (TAG, "")]:
            with self.subTest(tag=tag, sums=sums[:10]):
                done = write(tag, sums)
                self.assertNotEqual(done.returncode, 0)
                self.assertEqual(done.stdout, "")


if __name__ == "__main__":
    unittest.main()
