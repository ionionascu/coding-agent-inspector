# Install

You need a browser, two terminals, and the agent you want to watch. Use the latest Claude Code or Codex CLI release (a few earlier releases also work: see [Supported versions](limitations.md#supported-versions)). For a native Claude Code installation, run `claude update`, then `claude --version`. If you installed Claude Code through a package manager, update it there. If the command is missing or you use the stable channel, see [Claude Code installation and updates](https://code.claude.com/docs/en/setup).

## Download a release

Open the [official GitHub Releases page](https://github.com/ionionascu/coding-agent-inspector/releases). Choose the newest published version, including a **Pre-release** if you want the latest alpha. Under **Assets**, download **SHA256SUMS** and the archive for your computer into a new folder named `inspector` in Downloads. The inspector, [`session-compare`](compare.md) and the launchers are inside the archive. If the release list is empty, or no archive fits your computer, [build from source](#build-from-source).

| Computer | Choose the asset ending in |
| --- | --- |
| Mac with an Apple M-series chip | `-aarch64-apple-darwin.tar.gz` |
| Windows PC with an Intel or AMD 64-bit processor | `-x86_64-pc-windows-msvc.zip` |
| Linux PC with an Intel or AMD 64-bit processor and glibc 2.34 or later (Ubuntu 22.04+, Debian 12+, RHEL 9+, Amazon Linux 2023) | `-x86_64-unknown-linux-gnu.tar.gz` |
| Any other Linux PC with an Intel or AMD 64-bit processor, such as Ubuntu 20.04, Debian 11 or Amazon Linux 2 (static build, needs no glibc) | `-x86_64-unknown-linux-musl.tar.gz` |
| Linux with a 64-bit Arm processor (AWS Graviton, Arm VMs, Raspberry Pi with a 64-bit OS) and glibc 2.34 or later (Ubuntu 22.04+, Debian 12+, Raspberry Pi OS Bookworm, RHEL 9+, Amazon Linux 2023) | `-aarch64-unknown-linux-gnu.tar.gz` |

On a Mac, **Apple menu → About This Mac** shows the chip or processor. On Linux, `uname -m` prints `x86_64` or `aarch64`, and `ldd --version` prints the glibc version on its first line. Keep the downloaded archive intact for the checksum step. If your browser automatically extracts it, download it again with automatic extraction turned off.

## macOS or Linux

1. Open **Terminal** and check the download. Compare the hash on the first output line with the entry for your archive in `SHA256SUMS`. If they differ, discard that download.

   **macOS**

   ```sh
   cd "$HOME/Downloads/inspector"
   shasum -a 256 coding-agent-inspector-*.tar.gz
   cat SHA256SUMS
   ```

   **Linux**

   ```sh
   cd "$HOME/Downloads/inspector"
   sha256sum coding-agent-inspector-*.tar.gz
   cat SHA256SUMS
   ```

2. Run the three lines of the [quick start](../README.md#quick-start). They extract the inspector into `coding-agent-inspector` in your home folder and start it from there; leave that terminal running. In a **second terminal**, change into the project you want the agent to work on, then run the launcher by its full path, as shown. It keeps the agent in your project directory.

**On macOS**, the maintainer signs both executables, the inspector and `session-compare`, with Developer ID and has Apple notarize them before a release is published. Connect to the internet on the first launch of each so Gatekeeper can retrieve the ticket. Start the inspector and launcher from Terminal as shown. The download is a command-line tool, not an app, so double-clicking it in Finder shows an "Apple could not verify" warning even though it is notarized. Earlier releases and development CI downloads can still trigger an unidentified-developer warning. [Apple’s guide to opening downloaded apps](https://support.apple.com/en-us/102445).

## Windows

1. In **PowerShell**, check the download. Compare the printed hash with the entry for the same ZIP filename in `SHA256SUMS` (letter case does not matter). If it differs, discard that download.

   ```powershell
   Set-Location "$HOME/Downloads/inspector"
   (Get-FileHash .\coding-agent-inspector-*.zip -Algorithm SHA256).Hash
   Get-Content .\SHA256SUMS
   ```

2. Extract the inspector into your user folder and start it. Leave this PowerShell window running.

   ```powershell
   Expand-Archive -Path .\coding-agent-inspector-*.zip -DestinationPath $HOME
   Set-Location "$HOME/coding-agent-inspector"
   .\coding-agent-inspector.exe
   ```

   The executables have no Windows publisher signature. SmartScreen may warn about the download, and Smart App Control or your organization’s policy may block it. If blocked, use a locally permitted [build from source](#build-from-source) or ask your administrator for an approved build. [Microsoft’s Smart App Control guide](https://support.microsoft.com/en-us/windows/security/threat-malware-protection/smart-app-control-frequently-asked-questions).

3. Open <http://127.0.0.1:7070> in your browser. Open a **second PowerShell window** in the project you want to work on and run the included launcher by its full path. For Codex, run `& "$HOME/coding-agent-inspector/codex-with-inspector.cmd"` instead.

   ```powershell
   & "$HOME/coding-agent-inspector/claude-with-inspector.cmd"
   ```

## See your first call

Give Claude a prompt such as `Reply with the word hello.` A session should appear in the browser. Click its **api** row to see the request, response, tokens, and cost. The launchers pass their arguments on to the agent, so `--resume` and the like work. If the page stays empty, check that it says **live**, that you started the inspector first, and that you started a fresh agent process using the launcher.

The launcher enables full prompt, response and tool-detail capture for that one process. It is kept in `.coding-agent-inspector` in your home folder, which installing another version leaves alone ([Data folder](configuration.md#data-folder)); see [SECURITY.md](../SECURITY.md) for what it holds. Exit the launched session to stop writing raw body files. Then press **Ctrl+C** in the inspector terminal to finish pending writes and stop the server. To use it again, start the inspector and launch the agent in a second terminal. To capture every session without the launcher, see [Configuration](configuration.md#enable-it-for-every-claude-code-session).

## Compare two sessions

Once you have captured two sessions or more, start `session-compare`. The inspector can keep running:

```sh
cd "$HOME/coding-agent-inspector" && ./session-compare               # macOS or Linux
```

```powershell
Set-Location "$HOME/coding-agent-inspector"; .\session-compare.exe   # Windows PowerShell
```

Open <http://127.0.0.1:7071> and search for the sessions to put side by side. [Compare sessions](compare.md) explains the page and how to ask a Claude model about it.

## Build from source

Build the inspector yourself if no release fits your computer, your system blocks the downloaded executable, or you want the latest code. These steps assume nothing is installed yet. The pages are embedded in the binaries, so the build produces two executables that need no other files: the inspector and `session-compare`.

### 1. Install Git and Rust

Building needs Git to download the source, a C linker, and the latest stable Rust toolchain. If you already have Git and Rust, run `rustup update stable` and go to step 2.

**macOS**: in **Terminal**, install Apple's Command Line Tools, which include Git and the linker. Click **Install** in the window that opens and wait until it finishes. If it reports they are already installed, carry on.

```sh
xcode-select --install
```

Then install Rust. Press **Enter** to accept the default installation.

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

**Linux** (Debian or Ubuntu; on Fedora replace the first line with `sudo dnf install -y gcc curl git`): install the compiler tools, curl and Git, then Rust. Press **Enter** to accept the default installation.

```sh
sudo apt update && sudo apt install -y build-essential curl git
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

**Windows**: in **PowerShell**, install Git:

```powershell
winget install --id Git.Git -e
```

Then download **rustup-init.exe** (64-bit) from <https://rustup.rs> and run it. When it says the Visual Studio C++ prerequisites are missing, choose **1** (quick install), let the Visual Studio Installer finish, then press **Enter** to accept the default Rust installation.

On every OS, **close the terminal and open a new one** so it finds the new tools. Check that `cargo --version` and `git --version` both print a version.

### 2. Download and build

The source goes into `coding-agent-inspector-src` in your home folder, apart from a release install. The first build downloads dependencies, so it needs the internet and takes a few minutes.

**macOS or Linux**

```sh
git clone https://github.com/ionionascu/coding-agent-inspector.git "$HOME/coding-agent-inspector-src"
cd "$HOME/coding-agent-inspector-src"
cargo build --release --locked
```

**Windows (PowerShell)**

```powershell
git clone https://github.com/ionionascu/coding-agent-inspector.git "$HOME/coding-agent-inspector-src"
Set-Location "$HOME/coding-agent-inspector-src"
cargo build --release --locked
```

To build a published version instead of the latest code, run `git checkout <tag>` before `cargo build`, using the tag shown on the [Releases page](https://github.com/ionionascu/coding-agent-inspector/releases).

### 3. Start it

From the same folder, start the inspector and leave this terminal running:

```sh
./target/release/coding-agent-inspector          # macOS or Linux
```

```powershell
.\target\release\coding-agent-inspector.exe      # Windows PowerShell
```

Open <http://127.0.0.1:7070>. In a **second terminal**, change into the project you want the agent to work on and run the launcher from the source folder by its full path (`codex-with-inspector` for Codex):

```sh
"$HOME/coding-agent-inspector-src/claude-with-inspector.sh"            # macOS or Linux
```

```powershell
& "$HOME/coding-agent-inspector-src/claude-with-inspector.cmd"         # Windows PowerShell
```

Then continue with [See your first call](#see-your-first-call). Captured data goes to `.coding-agent-inspector` in your home folder, as with a release ([Data folder](configuration.md#data-folder)). To [compare sessions](compare.md), run `./target/release/session-compare` (`.\target\release\session-compare.exe` on Windows) from the same folder. For server options, see [Configuration](configuration.md#server-options).

### Update a source build

Stop the inspector and `session-compare` with **Ctrl+C** first (Windows can't replace a running executable), then fetch the latest code, rebuild and start it again:

```sh
cd "$HOME/coding-agent-inspector-src"
git pull
cargo build --release --locked
```

On Windows, use `Set-Location` instead of `cd`. Your sessions are kept: they are not in the source folder. Those of 0.1.0-alpha.9 and earlier, in its `data/` folder, are [moved to your home folder](configuration.md#sessions-from-earlier-versions) when you start the inspector from there.
