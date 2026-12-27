"""Build a native release archive and exercise its first-run commands after extraction."""

import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

import macos_archive

# The programs of a download. The first gives the archive and its folder their name.
PROGRAMS = ["coding-agent-inspector", "session-compare"]
# The newest glibc a -linux-gnu download may need: docs/install.md promises it runs from here on.
GLIBC_FLOOR = (2, 34)
PT_INTERP = 3
IMAGE_SUFFIXES = {".png", ".gif", ".jpg", ".jpeg", ".svg", ".webp"}


def elf_segment_types(binary):
    """The program header types of a 64-bit little-endian ELF executable."""
    data = Path(binary).read_bytes()
    assert data[:6] == b"\x7fELF\x02\x01", f"{binary} is not a 64-bit little-endian ELF file"
    phoff = int.from_bytes(data[0x20:0x28], "little")
    size = int.from_bytes(data[0x36:0x38], "little")
    count = int.from_bytes(data[0x38:0x3A], "little")
    return {int.from_bytes(data[phoff + i * size:phoff + i * size + 4], "little") for i in range(count)}


def glibc_versions(binary):
    """The glibc symbol versions the executable asks the dynamic loader for."""
    out = subprocess.check_output(["objdump", "-p", binary], text=True)
    return {tuple(map(int, v.split("."))) for v in re.findall(r"\bGLIBC_(\d+(?:\.\d+)+)\b", out)}


def check_linux_binary(binary, target):
    """A musl download must run without a loader; a glibc one on the glibc the install guide names."""
    if target.endswith("-linux-musl"):
        assert PT_INTERP not in elf_segment_types(binary), f"{binary} is not statically linked"
    elif target.endswith("-linux-gnu"):
        versions = glibc_versions(binary)
        assert versions, f"{binary} names no glibc version"
        newest = max(versions)
        floor = ".".join(map(str, GLIBC_FLOOR))
        assert newest <= GLIBC_FLOOR, f"{binary} needs glibc {'.'.join(map(str, newest))}, docs promise {floor}"


def about_targets(config="about.toml"):
    """The targets cargo-about resolves dependencies for when it writes THIRD-PARTY.txt."""
    text = Path(config).read_text(encoding="utf-8")
    match = re.search(r"^targets\s*=\s*\[(.*?)\]", text, re.S | re.M)
    assert match, f"{config} has no targets list"
    return re.findall(r'"([^"]+)"', match.group(1))


def check_notices_cover(target, config="about.toml"):
    """A download's THIRD-PARTY.txt must include the crates only its target uses."""
    assert target in about_targets(config), \
        f"add {target} to targets in {config} so THIRD-PARTY.txt covers its dependencies"


def check_local_links(document):
    """Relative links and images in shipped Markdown must resolve inside the archive."""
    markdown = document.read_text(encoding="utf-8")
    missing = []
    targets = re.findall(r"\]\(([^)\s]+)\)", markdown) + re.findall(r'(?:src|href)="([^"]+)"', markdown)
    for target in targets:
        if target.startswith("#") or re.match(r"^[a-z][a-z0-9+.-]*:", target, re.I):
            continue
        path = target.split("#", 1)[0]
        if not (document.parent / path).exists():
            missing.append(path)
    assert not missing, f"{document.name} links missing from the archive: {missing}"


def ship_markdown(name, folder, repository, version, shipped):
    """Copy a Markdown file into the archive, pointing links to files it doesn't ship at the tagged repository.

    Images link to their raw bytes so they still render, folders to their tree view, other files to their page.
    """
    text = Path(name).read_text(encoding="utf-8")

    def point(match):
        prefix, target, end = match.groups()
        if target.startswith("#") or re.match(r"^[a-z][a-z0-9+.-]*:", target, re.I):
            return match.group(0)
        path = target.split("#", 1)[0]
        if path in shipped:
            return match.group(0)
        assert Path(path).exists(), f"{name} links to {path}, which the repository doesn't have"
        if Path(path).suffix.lower() in IMAGE_SUFFIXES:
            view = "raw/refs/tags"
        elif Path(path).is_dir():
            view = "tree"
        else:
            view = "blob"
        return f"{prefix}{repository}/{view}/v{version}/{target}{end}"

    text = re.sub(r"(\]\()([^)\s]+)(\))", point, text)
    text = re.sub(r'((?:src|href)=")([^"]+)(")', point, text)
    (folder / name).write_text(text, encoding="utf-8")


def smoke_test(folder, project, version, windows):
    binaries = [folder / (name + (".exe" if windows else "")) for name in PROGRAMS]
    ext = ".cmd" if windows else ".sh"
    launcher = folder / ("claude-with-inspector" + ext)
    codex_launcher = folder / ("codex-with-inspector" + ext)
    expected = {*(binary.name for binary in binaries), launcher.name, codex_launcher.name, "LICENSE", "README.md",
                "CONTRIBUTING.md", "SECURITY.md", "THIRD-PARTY.txt"}
    contents = {entry.name for entry in folder.iterdir()}
    assert contents == expected, f"missing: {expected - contents}, unexpected: {contents - expected}"
    for document in folder.glob("*.md"):
        check_local_links(document)
    for name, binary in zip(PROGRAMS, binaries):
        assert subprocess.check_output([binary, "--version"], text=True).strip() == f"{name} {version}"

    # Launch from a separate project, like a user would. Use a stand-in for Claude
    # so this can check argument forwarding and capture paths without an account.
    if windows:
        stub = project.parent / "claude.cmd"
        stub.write_text(
            "@echo off\necho %OTEL_EXPORTER_OTLP_ENDPOINT%\necho %OTEL_EXPORTER_OTLP_LOGS_ENDPOINT%\n"
            "echo %OTEL_LOG_RAW_API_BODIES%\necho base=%ANTHROPIC_BASE_URL%\necho %~1\necho %~2\n"
        )
    else:
        stub = project.parent / "claude"
        stub.write_text(
            '#!/bin/sh\nprintf "%s\\n" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_LOGS_ENDPOINT" '
            '"$OTEL_LOG_RAW_API_BODIES" "base=$ANTHROPIC_BASE_URL" "$@"\n'
        )
        stub.chmod(0o755)

    env = os.environ.copy()
    env["PATH"] = str(stub.parent) + os.pathsep + env["PATH"]
    # The data folder is in the home folder, not in the download.
    home = project.parent / "home"
    home.mkdir()
    env["USERPROFILE" if windows else "HOME"] = str(home)
    data = home / ".coding-agent-inspector"
    env.pop("INSPECTOR_OTLP", None)
    env.pop("INSPECTOR_DATA_DIR", None)
    env.pop("INSPECTOR_PROXY", None)
    env.pop("ANTHROPIC_BASE_URL", None)
    env["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"] = "https://collector.example.invalid/v1/logs"
    args = [launcher, "--resume", "two words"]
    if windows:
        args = ["cmd.exe", "/d", "/c", "call", *args]
    raw = data / "raw-bodies"
    for base in [None, "http://127.0.0.1:14419/collector", "http://127.0.0.1:14419/collector/"]:
        if base is not None:
            env["INSPECTOR_OTLP"] = base
        endpoint = base or "http://127.0.0.1:4318"
        values = subprocess.check_output(args, env=env, cwd=project, text=True).splitlines()
        assert values == [endpoint, endpoint.rstrip("/") + "/v1/logs", f"file:{raw}", "base=", "--resume", "two words"], values
    # The proxy is opt-in, and never takes the place of a gateway already in use.
    for proxy, base in [("1", "http://127.0.0.1:4320/anthropic"), ("http://127.0.0.1:9/s/x/gw", "http://127.0.0.1:9/s/x/gw"), ("0", "")]:
        out = subprocess.check_output(args, env={**env, "INSPECTOR_PROXY": proxy}, cwd=project, text=True)
        assert out.splitlines()[3] == f"base={base}", out
    taken = {**env, "INSPECTOR_PROXY": "1", "ANTHROPIC_BASE_URL": "https://gateway.example.invalid"}
    assert subprocess.run(args, env=taken, cwd=project, capture_output=True).returncode == 1
    assert raw.is_dir()
    smoke_test_one_command(binaries[0], project, raw, env)
    smoke_test_codex(codex_launcher, project, env, windows)
    smoke_test_compare(binaries[1], project, data, env)


def smoke_test_codex(launcher, project, env, windows):
    """The Codex launcher passes its settings as -c options, then the user's arguments."""
    if windows:
        stub = project.parent / "codex.cmd"
        stub.write_text("@echo off\necho %*\n")
    else:
        stub = project.parent / "codex"
        stub.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
        stub.chmod(0o755)
    env = env.copy()
    env["PATH"] = str(stub.parent) + os.pathsep + env["PATH"]
    env.pop("INSPECTOR_OTLP", None)
    args = [launcher, "resume", "two words"]
    if windows:
        args = ["cmd.exe", "/d", "/c", "call", *args]
    for base in [None, "http://127.0.0.1:14419/collector", "http://127.0.0.1:14419/collector/"]:
        if base is not None:
            env["INSPECTOR_OTLP"] = base
        logs = (base or "http://127.0.0.1:4318").rstrip("/") + "/v1/logs"
        out = subprocess.check_output(args, env=env, cwd=project, text=True)
        if windows:
            # cmd.exe echoes the command line as written, quotes and all.
            assert f'endpoint=\\"{logs}\\"' in out and out.rstrip().endswith('resume "two words"'), out
            continue
        assert out.splitlines() == [
            "-c", f'otel.exporter={{otlp-http={{endpoint="{logs}",protocol="binary"}}}}',
            "-c", "otel.log_user_prompt=true", "-c", "otel.log_agent_responses=true",
            "-c", "otel.log_sse_deltas=false", "-c", "otel.tool_result.max_bytes=65536",
            "resume", "two words"], out
    out = subprocess.check_output(args, env={**env, "INSPECTOR_PROXY": "1"}, cwd=project, text=True)
    url = "http://127.0.0.1:4320/codex"
    assert (f'"openai_base_url=\\"{url}\\""' if windows else f'openai_base_url="{url}"') in out, out


def smoke_test_one_command(binary, project, raw, env):
    """`coding-agent-inspector claude` starts the inspector and the agent, and `stop` ends the inspector."""
    ports = []
    for _ in range(2):
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            ports.append(str(free.getsockname()[1]))
    own = [binary, "--ui-port", ports[0], "--otlp-port", ports[1]]
    env = {**env, "ANTHROPIC_BASE_URL": ""}
    # Into a file: on Windows the inspector it leaves running holds on to a pipe it is started with.
    printed = project.parent / "printed"
    try:
        with printed.open("w", encoding="utf-8") as out:
            subprocess.run([*own, "--no-open", "claude", "--resume", "two words"], env=env, cwd=project, stdout=out,
                           check=True, timeout=120)
        endpoint = f"http://127.0.0.1:{ports[1]}"
        values = printed.read_text(encoding="utf-8").splitlines()
        assert values == [endpoint, endpoint + "/v1/logs", f"file:{raw}", "base=", "--resume", "two words"], values
        with urllib.request.urlopen(f"http://127.0.0.1:{ports[0]}/api/info", timeout=5) as response:
            assert json.load(response)["otlp_endpoint"] == endpoint
    finally:
        with printed.open("w", encoding="utf-8") as out:
            subprocess.run([*own, "stop"], env=env, cwd=project, stdout=out, check=True, timeout=60)


def smoke_test_compare(binary, project, data, env):
    """session-compare serves its page, and the sessions in the inspector's data folder, from any folder."""
    events = data / "events"
    events.mkdir(parents=True, exist_ok=True)
    call = {"kind": "log", "name": "api_request", "ts_ms": 1_800_000_000_000, "received_ms": 1, "session_id": "smoke-test",
            "attrs": {"model": "claude-test", "request_id": "r1"}, "resource": {"service.name": "claude-code"}}
    (events / "smoke-test.jsonl").write_text(json.dumps(call) + "\n", encoding="utf-8")
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]

    def get(path):
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as response:
            return response.read().decode("utf-8")

    server = subprocess.Popen([binary, "--port", str(port)], cwd=project, env=env)
    try:
        deadline = time.monotonic() + 30
        while True:
            assert server.poll() is None, f"{binary.name} ended with {server.returncode}"
            try:
                page = get("/")
                break
            except OSError:
                assert time.monotonic() < deadline, f"{binary.name} did not start"
                time.sleep(0.1)
        assert "<title>Session Compare</title>" in page, page
        for file in re.findall(r'(?:src|href)="([^":]+)"', page):
            assert get("/" + file), f"{file} is empty"
        sessions = json.loads(get("/api/sessions"))["sessions"]
        assert [session["id"] for session in sessions] == ["smoke-test"], sessions
    finally:
        server.terminate()
        server.wait(timeout=30)


def main(target):
    name = PROGRAMS[0]
    metadata = subprocess.check_output(["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"])
    package = json.loads(metadata)["packages"][0]
    version = package["version"]
    repository = package["repository"]
    windows = os.name == "nt"
    ext = ".cmd" if windows else ".sh"
    launchers = ["claude-with-inspector" + ext, "codex-with-inspector" + ext]
    check_notices_cover(target)
    built = [Path("target") / target / "release" / (program + (".exe" if windows else "")) for program in PROGRAMS]
    for binary in built:
        check_linux_binary(binary, target)
    dist = Path("target/dist").resolve()
    dist.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="inspector download ") as tmp:
        root = Path(tmp).resolve()
        folder = root / "stage" / name
        folder.mkdir(parents=True)
        files = [*built, *map(Path, launchers), Path("LICENSE"), Path("target/notices/THIRD-PARTY.txt")]
        documents = ["README.md", "CONTRIBUTING.md", "SECURITY.md"]
        shipped = {source.name for source in files} | set(documents)
        for source in files:
            shutil.copy2(source, folder)
        for document in documents:
            ship_markdown(document, folder, repository, version, shipped)
        base_name = dist / f"{name}-v{version}-{target}"
        if target.endswith("-apple-darwin"):
            archive = macos_archive.make_archive(folder, base_name)
        else:
            archive = shutil.make_archive(str(base_name), "zip" if windows else "gztar", folder.parent, name)
        unpacked = root / "extracted"
        shutil.unpack_archive(archive, unpacked)
        project = root / "my project"
        project.mkdir()
        smoke_test(unpacked / name, project, version, windows)
        print(f"Verified {Path(archive).name}")


if __name__ == "__main__":
    main(sys.argv[1])
