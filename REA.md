# REA: Reverse Engineer Anything

[← Back to README](README.md)

clai integrates [morluto/rea](https://github.com/morluto/rea) on demand for reverse engineering shipped artifacts: native binaries, Electron/JS apps, .NET assemblies, Android packages, firmware, and saved captures. (Use normal file reads for source repositories.)

## Commands

Run `/rea` to open the picker, or pass a subcommand directly:

| Command | Purpose |
| --- | --- |
| `/rea setup` | Install (if missing) and connect REA |
| `/rea install` | Install the latest `rea-agents` release privately for clai |
| `/rea update` | Stage the latest release without interrupting a live analysis |
| `/rea use` | Connect if needed and insert `@rea` in your draft |
| `/rea on` / `/rea off` | Enable for this session / stop clai's managed REA server |
| `/rea status` | Check install, connection, and update state without starting the server |
| `/rea reconnect` | Reconnect or adopt a staged update |
| `/rea guide` | Open the built-in usage guide |
| `/rea engines` | Check engine readiness (Ghidra, Hopper, IDA, Kuna) and exact fix commands |
| `/rea engines install ghidra` | Download and set up official Ghidra (with confirmation) |
| `/rea engines install java` | Install a private Eclipse Temurin JDK 21 for REA only (with confirmation) |
| `/rea engines use <engine> <path>` | Point REA at an existing Ghidra folder, JDK home, Hopper launcher, IDA MCP config, or Kuna binary |
| `/rea engines remove <engine>` | Forget an engine (asks before deleting clai-installed files) |
| `/rea <task>` | Run `@rea <task>` (e.g. `/rea inspect this Electron app`) |

Type `@rea` anywhere in a prompt to attach REA. (Use `@./rea` to attach a file literally named `rea`.) In `ask` or `plan` mode, run `/rea use` first to connect it.

## Installation (no npm required)

`/rea setup` installs into `~/.clai/tools/rea` (or `$CLAI_DATA_DIR/tools/rea`) with user permissions — no admin access, system package manager, or preinstalled Node/npm required:

- Uses `CLAI_REA_NODE` first, then clai's Node, then `node` on `PATH`; downloads a verified portable Node build if none matches.
- Disk usage: ~250 MB with existing Node, ~450 MB with portable Node.
- Does not touch other tools' MCP configs, skills, or `.clai/mcp.json`.
- Press `Esc` to cancel an install.
- To switch an existing install to a different Node via `CLAI_REA_NODE`, delete `~/.clai/tools/rea/current.json` and re-run `/rea setup`.

## Analysis engines

JavaScript/Electron inspection, .NET assemblies, archives, Mach-O headers, plists, signatures, and metadata need **no engine**. Native decompilation (pseudocode, procedures, strings, xrefs, assembly) requires **Ghidra**, **Hopper**, **IDA**, or **Kuna**.

| Platform | `/rea engines install ghidra` | `/rea engines install java` (JDK 21) |
| --- | --- | --- |
| macOS arm64 / x64 | Supported (builds decompiler; needs Xcode Command Line Tools) | Supported |
| Linux x64 (glibc) | Supported (prebuilt decompiler) | Supported |
| Linux arm64 (glibc) | Supported (builds decompiler; needs `make`, `g++`, `bison`) | Supported |
| Windows x64 | Supported (upstream Ghidra support on Windows is experimental) | Supported |
| Windows arm64, musl/Alpine, 32-bit | Not offered — bring your own via `/rea engines use ghidra <path>` | Not offered on musl — use `/rea engines use java <JDK home>` |

- **Disk space:** Ghidra needs ~570 MB download / ~1.6 GB peak / ~900 MB final; Temurin JDK 21 needs ~200 MB download / ~345 MB final.
- **Commercial / BYO engines:** Connect Hopper, IDA (MCP registration file), or Kuna with `/rea engines use <engine> <path>`.
- **macOS universal (fat) Mach-O files:** Ghidra and Kuna cannot open fat binaries directly. Thin one slice into scratch first:
  ```sh
  lipo <file> -thin arm64 -output /tmp/<name>-arm64
  ```
  (Use `llvm-lipo` if `lipo` is unavailable, or use Hopper directly.)
- Engine settings live in `~/.clai/tools/rea/engines.json` (`0600`) and override `GHIDRA_INSTALL_DIR`, `JAVA_HOME`, `HOPPER_LAUNCHER_PATH`, `REA_IDA_MCP_CONFIG`, and `REA_KUNA_COMMAND` for REA only (your shell stays unchanged). Run `/rea reconnect` after changing env vars manually.

## Working efficiently with large binaries

- Keep a target open for follow-up questions; close it (`close_binary`) or run `/rea off` when done to free RAM.
- With deferred Ghidra startup, the first engine-backed query takes the longest because it imports and analyzes the binary.
- For repeated work across sessions on one large binary, set `REA_GHIDRA_PROJECT_PATH` or `REA_GHIDRA_CHECKPOINT_DIR` before launching clai.

### Memory and timeout overrides

Defaults scale automatically (up to 768 MiB Node old-space heap for REA, 1 GiB JVM heap for Ghidra; 2-hour startup limits for Ghidra/Hopper, 10-minute Swift helper compile). Managed REA calls have no automatic execution timeout unless cancelled or explicitly bounded.

Set before starting clai only when needed (values take effect on the next REA connection):

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLAI_REA_NODE_HEAP_MIB` | up to `768` | Raise if REA's Node process hits heap exhaustion (e.g. `1536`) |
| `GHIDRA_HEADLESS_MAXMEM` (or `GHIDRA_MAXMEM`) | up to `1G` | Raise if headless Ghidra runs out of JVM heap (e.g. `2G`) |
| `REA_GHIDRA_STARTUP_TIMEOUT_MS` | `7200000` (2 h) | Ghidra import/analysis/readiness timeout (ms) |
| `REA_HOPPER_STARTUP_TIMEOUT_MS` | `7200000` (2 h) | Hopper startup timeout (ms) |
| `REA_SWIFTC_COMPILE_TIMEOUT_MS` | `600000` (10 m) | Swift helper compile timeout (ms) |
| `REA_GHIDRA_PROJECT_PATH` | — | Reopen an existing Ghidra project |
| `REA_GHIDRA_CHECKPOINT_DIR` | — | Save/restore an analysis checkpoint across sessions |
| `CLAI_REA_NODE` | auto | Path to a `node` executable used during install/update |

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Java missing or too old for Ghidra | Run `/rea engines install java` (installs private JDK 21 without changing system Java). |
| Ghidra install fails waiting on build tools | macOS: install Xcode Command Line Tools (`xcode-select --install`). Linux arm64: install `make`, `g++`, `bison`. |
| Ghidra/Kuna refuses a macOS binary | Universal (fat) Mach-O — thin one slice with `lipo <file> -thin arm64 -output <path>` and retry. |
| Out of memory during analysis | Raise only the affected heap: `CLAI_REA_NODE_HEAP_MIB=1536` or `GHIDRA_HEADLESS_MAXMEM=2G`, restart clai, and reconnect. |
| Update installed, still using old version | Run `/rea reconnect` when ready to replace the live server. |
| Another session is installing REA | Wait for the other clai process to finish and retry. |
| GitHub API rate limit (60 req/h) during Ghidra install | Wait for reset or install Ghidra yourself and point to it with `/rea engines use ghidra <folder>`. |
| Platform not supported for auto-install | Install Ghidra/JDK manually and register via `/rea engines use`. |
| Linux process inspection fails | Ensure a procps-compatible `ps` is installed. |
| Switching Node binary for REA | Delete `~/.clai/tools/rea/current.json`, export `CLAI_REA_NODE=/path/to/node`, and run `/rea setup`. |

Android, firmware, and capture tools (JADX, apktool, binwalk, tshark, etc.) are not installed by clai; `/rea engines` shows any missing prerequisites. clai never executes the target binary.
