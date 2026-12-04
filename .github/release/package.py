"""Build a native release archive and exercise its first-run commands after extraction."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile


def check_local_links(document):
    """Relative links and images in shipped Markdown must resolve inside the archive."""
    markdown = document.read_text(encoding="utf-8")
    missing = []
    for target in re.findall(r"\]\(([^)\s]+)\)", markdown):
        if target.startswith("#") or re.match(r"^[a-z][a-z0-9+.-]*:", target, re.I):
            continue
        path = target.split("#", 1)[0]
        if not (document.parent / path).exists():
            missing.append(path)
    assert not missing, f"{document.name} links missing from the archive: {missing}"


def smoke_test(folder, project, version, windows):
    name = "coding-agent-inspector"
    binary = folder / (name + ".exe" if windows else name)
    launcher = folder / ("claude-with-inspector.cmd" if windows else "claude-with-inspector.sh")
    expected = {binary.name, launcher.name, "LICENSE", "README.md", "CONTRIBUTING.md",
                "SECURITY.md", "THIRD-PARTY.txt"}
    contents = {entry.name for entry in folder.iterdir()}
    assert contents == expected, f"missing: {expected - contents}, unexpected: {contents - expected}"
    for document in folder.glob("*.md"):
        check_local_links(document)
    assert subprocess.check_output([binary, "--version"], text=True).strip() == f"{name} {version}"

    # Launch from a separate project, like a user would. Use a stand-in for Claude
    # so this can check argument forwarding and capture paths without an account.
    if windows:
        stub = project.parent / "claude.cmd"
        stub.write_text(
            "@echo off\necho %OTEL_EXPORTER_OTLP_ENDPOINT%\necho %OTEL_EXPORTER_OTLP_LOGS_ENDPOINT%\n"
            "echo %OTEL_LOG_RAW_API_BODIES%\necho %~1\necho %~2\n"
        )
    else:
        stub = project.parent / "claude"
        stub.write_text(
            '#!/bin/sh\nprintf "%s\\n" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_LOGS_ENDPOINT" '
            '"$OTEL_LOG_RAW_API_BODIES" "$@"\n'
        )
        stub.chmod(0o755)

    env = os.environ.copy()
    env["PATH"] = str(stub.parent) + os.pathsep + env["PATH"]
    env.pop("INSPECTOR_OTLP", None)
    env.pop("INSPECTOR_DATA_DIR", None)
    env["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"] = "https://collector.example.invalid/v1/logs"
    args = [launcher, "--resume", "two words"]
    if windows:
        args = ["cmd.exe", "/d", "/c", "call", *args]
    raw = folder / "data" / "raw-bodies"
    for base in [None, "http://127.0.0.1:14419/collector", "http://127.0.0.1:14419/collector/"]:
        if base is not None:
            env["INSPECTOR_OTLP"] = base
        endpoint = base or "http://127.0.0.1:4318"
        values = subprocess.check_output(args, env=env, cwd=project, text=True).splitlines()
        assert values == [endpoint, endpoint.rstrip("/") + "/v1/logs", f"file:{raw}", "--resume", "two words"], values
    assert raw.is_dir()


def main(target):
    name = "coding-agent-inspector"
    metadata = subprocess.check_output(["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"])
    package = json.loads(metadata)["packages"][0]
    version = package["version"]
    repository = package["repository"]
    windows = os.name == "nt"
    binary = name + (".exe" if windows else "")
    launcher = "claude-with-inspector.cmd" if windows else "claude-with-inspector.sh"
    dist = Path("target/dist").resolve()
    dist.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="inspector download ") as tmp:
        root = Path(tmp).resolve()
        folder = root / "stage" / name
        folder.mkdir(parents=True)
        for source in [Path("target") / target / "release" / binary, Path(launcher),
                       Path("LICENSE"), Path("SECURITY.md"), Path("target/notices/THIRD-PARTY.txt")]:
            shutil.copy2(source, folder)
        readme = Path("README.md").read_text(encoding="utf-8")
        (folder / "README.md").write_text(
            readme.replace("](docs/images/", f"]({repository}/raw/refs/tags/v{version}/docs/images/"),
            encoding="utf-8",
        )
        contributing = Path("CONTRIBUTING.md").read_text(encoding="utf-8")
        (folder / "CONTRIBUTING.md").write_text(
            contributing.replace("](AGENTS.md)", f"]({repository}/blob/v{version}/AGENTS.md)"),
            encoding="utf-8",
        )
        # A tar header normally records the account that staged the files.
        macos = target.endswith("-apple-darwin")
        archive = shutil.make_archive(str(dist / f"{name}-v{version}-{target}"),
                                      "zip" if windows else "gztar", folder.parent, name,
                                      owner="root" if macos else None, group="wheel" if macos else None)
        if macos:
            with tarfile.open(archive) as tar:
                for entry in tar:
                    assert (entry.uid, entry.gid, entry.uname, entry.gname) == (0, 0, "root", "wheel"), entry.name
        unpacked = root / "extracted"
        shutil.unpack_archive(archive, unpacked)
        project = root / "my project"
        project.mkdir()
        smoke_test(unpacked / name, project, version, windows)
        print(f"Verified {Path(archive).name}")


if __name__ == "__main__":
    main(sys.argv[1])
