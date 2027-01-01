<div align="center">

# clai

An AI coding and authorized security agent for the terminal.

[![CI](https://github.com/pentoshi007/clai/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/pentoshi007/clai/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/pentoshi007/clai?label=release&color=2eebff)](https://github.com/pentoshi007/clai/releases)
[![npm](https://img.shields.io/npm/v/@pentoshi/clai?color=cb3837&logo=npm)](https://www.npmjs.com/package/@pentoshi/clai)
[![License: MIT](https://img.shields.io/badge/license-MIT-4ade80)](LICENSE)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-64748b)](#install)

[Install](#install) · [Quick start](#quick-start) · [Identities & modes](#identities-and-modes) · [Best setups](#best-setups) · [Providers](#providers) · [Troubleshooting](#troubleshooting) · [Docs](#documentation)

<img src=".github/assets/clai-opentui.svg" alt="clai in the OpenTUI interface reading src/server.ts, adding a /health endpoint, running tests, and summarizing the result" width="860">

</div>

clai reads repositories, edits files with diffs, runs commands and background jobs, drives browsers, connects to MCP servers and reverse-engineering engines, and runs scoped security assessments across **49 model providers** — keyless free tier, account sign-ins, API keys, or local Ollama.

## Install

**macOS and Linux**

```sh
curl -fsSL https://downloads.clai.aniketpandey.website/install/install.sh | sh
```

**Homebrew**

```sh
brew tap pentoshi007/clai && brew install clai
```

**Windows (PowerShell)**

```powershell
irm https://downloads.clai.aniketpandey.website/install/install.ps1 | iex
```

**npm (Node.js 22+)**

```sh
npm install -g @pentoshi/clai
```

- Native binaries bundle their runtime; Node.js is only required for the npm package.
- Set `CLAI_BIN_DIR` to change the shell/PowerShell install location.
- On macOS/Linux, the npm package ships a pinned Bun for OpenTUI as an optional dependency, so no `curl`, `unzip` or separate Bun install is needed. If optional dependencies are skipped, clai falls back to installing Bun; set `CLAI_NO_BUN_AUTO_INSTALL=1` to skip that and use `clai --classic`.
- The shell installer falls back to `wget` when `curl` is missing and to `~/.local/bin` when `sudo` is unavailable. On musl systems such as Alpine, use the npm package (Classic UI).
- Downloads verify SHA-256 checksums before install. Manual downloads: [GitHub Releases](https://github.com/pentoshi007/clai/releases). Source checkout: [CONTRIBUTING.md](CONTRIBUTING.md#source-setup).

## Quick start

```sh
clai
```

Fresh installs start on the keyless `free` provider in `agent` mode with the `developer` identity. No account or API key is needed to start.

```sh
# Sign in with an existing subscription/account
clai auth chatgpt        # or: supergrok, copilot, cline, kiro, omnirush, qoder, antigravity, freebuff
clai use chatgpt

# Add an API key (hidden prompt; repeat to add up to 10 keys per provider)
clai set deepseek
clai use deepseek

# Use a local Ollama model (pull a model in Ollama first)
clai set ollama --url http://localhost:11434
clai use ollama
clai model <downloaded-model>

# Run one-shot prompts or pipe input
clai "explain this repository and its entrypoint"
clai --mode agent "add a /health endpoint and run the tests"
git diff | clai --quiet "review this diff for bugs"
```

Inside clai, type `/ask` for read-only questions, `/plan` to review a plan before editing, `/model` to pick a model, and `/help` for all commands.

## Identities and modes

clai pairs **2 identities** with **3 modes**.

### Identities

| Identity | Purpose | Switch command |
| --- | --- | --- |
| `developer` (default) | Software engineering, debugging, builds, browser verification, tests | `/developer` · `/identity developer` · `clai --identity developer` |
| `hacker` | Authorized pentesting, bug bounty, VAPT, red team, reverse engineering | `/hacker` · `/identity hacker` · `clai --identity hacker` |

- Press `Ctrl+I` (in terminals supporting Kitty/CSI-u keys) or run `/identity` to toggle.
- Persist a default with `/identity default hacker` (or `developer`).
- `hacker` automatically surfaces `clai-superman-skill` for substantive security work and pairs naturally with `/scope`, `/setup`, `/mcp caido|zap|burp-dast`, and `/rea`.

### Modes and permissions

| Mode | What it does |
| --- | --- |
| `agent` (default) | Executes file, shell, browser, terminal, and MCP actions under your permission policy. |
| `ask` | Read-only answers and investigation. |
| `plan` | Researches and writes a plan. Review with `/view-plan`, run with `/implement`, drop with `/discard`. |

- Switch with `/ask`, `/agent`, `/plan`, or `Shift+Tab`.
- Permissions: new setups start on `full-access`. Use `/permissions default` to prompt before changes, or `/permissions auto-allow` to allow eligible actions while still confirming risky/out-of-folder operations.
- Permissions govern clai's tools only — they are not an OS sandbox. Details: [modes and permissions](guides/usage.md#modes-and-permissions).

## What clai does

- **49 model providers + rotation & fallback:** Store up to 10 keys/accounts per provider with automatic rotation on rate limits, quota, auth, or server errors. Enable cross-provider failover with `/fallback on` (restrict with `/freeonly on`).
- **Goals (`/goal <condition>`):** Keeps working turn after turn until an evaluator confirms the condition holds.
- **Persistent sessions (`/minimise`):** Detach while the agent keeps running; reattach later or from multiple terminals/SSH windows at once.
- **Parallel subagents (`/orchestrator on`):** Delegate independent research or implementation tasks (1–15 workers, default 6; workers share the tree and claim their files, with revertible edits and optional Git worktrees).
- **Interactive terminals & background jobs:** Drive SSH, REPLs, debuggers, and DB consoles across turns. Eligible foreground commands move to Responder at timeout without restarting. Press `Ctrl+B` to move one sooner.
- **[Browser automation](guides/usage.md#browser-automation):** `clai browser attach` verifies your running Chrome Default profile and pins one tab per agent. Supports batched actions, existing logins and local test-account TOTP; never silently switches profiles.
- **MCP servers (`/mcp`):** Built-in `chrome`, `firefox`, `caido`, and `zap`, plus `burp-dast`, `gmail`, 12 catalog presets, and custom stdio/HTTP/SSE/OAuth servers.
- **Reverse engineering (`/rea` / `@rea`):** On-demand Reverse Engineer Anything for binaries, Electron/JS, .NET, Android, firmware, and captures — installs without npm, plus optional Ghidra and JDK 21 installers.
- **Authorized security testing (`/scope`, `/setup`, `clai-superman-skill`):** Target allow/exclude rules, rate/concurrency caps, tool setup helper, and on-demand methodology across web, API, mobile, cloud, AD, native, and AI targets.
- **Long-session continuity:** Context compaction keeps instructions and recent prompts intact; `/changes` shows per-file session diffs; `/prompts` browses past prompts with model/effort metadata.
- **Encrypted secrets (`/creds`) & sudo:** AES-256-GCM vault for multiline secrets, SSH keys, and the machine sudo password (never echoed to the model).
- **Shell compression (`/rtk`):** Optional token savings on eligible shell output.
- **Web search (`/search`):** DuckDuckGo (default, no key), Brave, Tavily, or Exa.

## Best setups

### Connect your signed-in Chrome

Having Chrome open isn't enough. On the desktop where you run `agent-browser`:

1. In your signed-in **Default** profile (Chrome 144+), paste `chrome://inspect/#remote-debugging` into the address bar and press Enter.
2. Enable **Remote debugging**. You don't need to restart Chrome or open a new profile.
3. Start a browser task in clai. When Chrome asks for permission, click **Allow** only for the connection you just requested.

Debugging grants access to signed-in accounts, even though each agent uses one pinned tab. Turn it off when you're done. If no prompt appears, run `clai browser doctor` on the same desktop and follow the [browser troubleshooting steps](guides/usage.md#browser-automation).

### Developer identity (`developer`)

Best starting combo: `clai` (`developer` + `agent`) + `.clai/context.md` + `/rtk on` + `/mcp add context7` (live docs) & `/mcp add github` (PRs/issues) activated via `/mcp all` + `/search tavily` (or `brave`/`exa`).

| Workflow | Recommended setup |
| --- | --- |
| **Daily coding & bug fixes** | `developer` + `agent` + `.clai/context.md` + `/rtk on` + `@mcp:context7` |
| **Large features / refactors** | `/plan` → review with `/view-plan` → `/implement` + `/orchestrator on` (`/orchestrator models`; workers claim their files in the shared tree) |
| **Unattended build/test loop** | `agent` + `/permissions auto-allow` (or `full-access`) + `/goal "all tests pass and npm run build exits 0"` + `/minimise` |
| **Web UI & login verification** | `agent` + Chrome 144+ with `chrome://inspect/#remote-debugging` enabled + `agent-browser` 0.45.1+ |
| **High-uptime / rate-limited APIs** | Repeat `clai set <provider>` (up to 10 keys) + `/fallback on` (+ `/freeonly on` for free-category fallback) |
| **Remote / SSH work** | `/creds` (SSH keys + Machine sudo password) + start clai on the host → `/minimise` → `clai --resume` |
| **Deep architecture / debugging** | `/effort high` (or `xhigh`/`max`); `/effort ultra` picks the model ceiling and enables orchestration |
| **Sensitive repo / ephemeral run** | `clai --no-history` or `clai privacy on` |

### Hacker identity (`hacker`)

Run `clai authorize-pentest AGREE` once before active testing. Test only systems you own or have written permission to assess.

**Pre-flight before starting** (highest quality & fewest stalls):
1. Run `/setup` first to install/update required local security tools for your OS/arch.
2. Start **Caido** or **ZAP** and connect MCPs up front: `/mcp setup caido` (or `/mcp setup zap`), `/mcp add gmail` (auto-reads OTPs/signup links), then `/mcp all` (or `@mcp:caido @mcp:gmail`) to keep them active.
3. Use the [Chrome workflow](guides/usage.md#browser-automation) on the authorized desktop. Verify the test identity before continuing; do not use personal accounts for tests.
4. Enable `/rtk on`, `/orchestrator on`, `/effort high` (or `ultra`), `/search tavily` (or `brave`/`exa`), `/creds` (test creds + Machine sudo password), and backup keys + `/fallback on`.

| Workflow | Recommended setup |
| --- | --- |
| **Bug bounty** | Pre-flight above + `clai --identity hacker` + `/scope add` with exact targets/exclusions + `clai scope new --session <id> --max-rate <n> --max-concurrency <n>` + `/minimise` for long hunts |
| **Pentesting / VAPT** | Pre-flight above + `clai --identity hacker` + `clai scope new --session <id> --name "<engagement>" --targets "..." --exclude "..." --phases recon,enumeration,authentication,exploitation --ports "..." --expires "<iso>" --note "<auth ref>"` + `/mcp add burp-dast` (optional) + `/save <engagement>` |
| **Mobile / Electron / binary RE** | `/hacker` + `/rea setup` → `/rea engines` (install Ghidra + JDK 21 for native decompilation) → `@rea inspect ./app` |
| **Security code review / audit** | `/hacker` + `/plan` + `/orchestrator on` + `/effort high` (`clai-superman-skill` loads automatically) |

Copy-paste commands and full setup checklists: [best setups by identity](guides/usage.md#best-setups).

## Persistent sessions

```sh
/minimise              # inside clai: detach while the agent keeps running
clai --resume          # reattach to the latest live or saved session
clai --resume <id>     # attach to a specific session (unique prefix works)
clai -c                # resume the latest session for this directory
clai history           # list sessions and live status
```

Every attached terminal shares the same conversation while keeping its own size, draft, and scroll position. On Linux and macOS, `sudo clai` uses your invoking account's config, history, and sessions. See [persistent sessions](guides/sessions.md).

## Interfaces and terminals

| Platform | Interface | Recommended terminal | Other supported terminals |
| --- | --- | --- | --- |
| macOS | OpenTUI (default), Classic via `--classic` | [iTerm2](https://iterm2.com/) | [Kitty](https://sw.kovidgoyal.net/kitty/), [WezTerm](https://wezterm.org/), [Alacritty](https://alacritty.org/), Terminal.app |
| Linux | OpenTUI (default), Classic via `--classic` | [Kitty](https://sw.kovidgoyal.net/kitty/) | [WezTerm](https://wezterm.org/), [Alacritty](https://alacritty.org/) |
| Windows | Classic only | [Windows Terminal](https://learn.microsoft.com/windows/terminal/) | [WezTerm](https://wezterm.org/), [Alacritty](https://alacritty.org/) |

OpenTUI needs at least 60×14 cells and falls back to Classic below that. WSL and SSH sessions running on Linux use OpenTUI, while mouse/key capabilities come from your local terminal. See [terminal interface](guides/interface.md).

## Providers

Use `clai set <provider>` (or `--from-env <VAR>`), `/set` to manage/disable/reorder keys, `/model` to select models, and `/usage` to inspect token, cache, and quota usage. Full setup and quirks: [PROVIDERS.md](PROVIDERS.md).

<details>
<summary><b>Account sign-ins (9)</b>: ChatGPT, Grok subscription, GitHub Copilot, Cline, Kiro, OmniRush, Qoder, Antigravity, Freebuff</summary>

| Provider | ID | Sign-in | Notes |
| --- | --- | --- | --- |
| ChatGPT (Codex) | `codex` | `clai auth chatgpt` | Browser, `--headless`, or `--import`. |
| [Grok subscription](PROVIDERS.md#grok-subscription) | `supergrok` | `clai auth supergrok` | SuperGrok / X Premium; browser, `--headless`, or `--import`. Separate from `grok` API keys. |
| GitHub Copilot | `copilot` | `clai auth copilot` | Browser/device flow or `--import`. |
| Cline | `cline` | `clai auth cline` | Device flow or `--import`. |
| Kiro AI | `kiro` | `clai auth kiro` | Social, AWS Builder ID, IAM Identity Center, or `--import`. |
| OmniRush | `omnirush` | `clai auth omnirush` | Device flow or `--import`. |
| Qoder | `qoder` | `clai auth qoder` | Browser, `--headless`, `--import`, or `--pat`. |
| Google Antigravity | `antigravity` | `clai auth antigravity` | Google loopback, `--headless`, or `--import` (`agy`). |
| Freebuff | `freebuff` | `clai auth freebuff` | Browser, `--headless`, or `--import` (inference requires server admission). |

</details>

<details>
<summary><b>Keyless & local (2)</b>: Free, Ollama</summary>

| Provider | ID | Setup |
| --- | --- | --- |
| Free | `free` | No key needed (`free-1/*` OpenCode Zen, `free-2/*` Kilo); optional `FREE_API_KEY`. |
| Ollama | `ollama` | `OLLAMA_HOST` or `clai set ollama --url http://localhost:11434`. |

</details>

<details>
<summary><b>API-key providers (38)</b>: Anthropic, OpenAI, Gemini, Grok, DeepSeek, Mistral, OpenRouter, OpenCode Go, and more</summary>

| Provider | ID | Environment variable |
| --- | --- | --- |
| AgentRouter | `agentrouter` | `AGENTROUTER_API_KEY` |
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY` |
| AWS Mantle | `aws-mantle` | `ANTHROPIC_API_KEY` |
| Bynara | `bynara` | `BYNARA_API_KEY` |
| Constellation Gate | `constellation` | `GATE_API_KEY` |
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` |
| ExpLabs | `explabs` | `EXPLABS_API_KEY` |
| Fireworks | `fireworks` | `FIREWORKS_API_KEY` |
| Google Gemini | `gemini` | `GEMINI_API_KEY` |
| GLM / Zhipu | `glm` | `GLM_API_KEY`, `ZHIPU_API_KEY`, or `ZAI_API_KEY` |
| [Grok (xAI)](PROVIDERS.md#grok-xai) | `grok` (`xai`) | `XAI_API_KEY` (optional `XAI_BASE_URL`) |
| Hetzner | `hetzner` | `HETZNER_API_KEY` |
| Hinoki | `hinoki` | `HINOKI_API_KEY` (optional `HINOKI_BASE_URL`) |
| Kimi / Moonshot | `kimi` | `KIMI_API_KEY` or `MOONSHOT_API_KEY` |
| Lightning AI | `lightning` | `LIGHTNING_API_KEY` (optional `LIGHTNING_BASE_URL`) |
| Merge Gateway | `merge-gateway` | `MERGE_GATEWAY_API_KEY` |
| Meta Model API | `meta` | `MODEL_API_KEY` |
| Xiaomi MiMo | `mimo` | `MIMO_API_KEY` |
| MiniMax | `minimax` | `MINIMAX_API_KEY` |
| Mistral | `mistral` | `MISTRAL_API_KEY` (optional `MISTRAL_BASE_URL`) |
| Modal | `modal` | `MODAL_PROXY_TOKEN_ID` + `MODAL_PROXY_TOKEN_SECRET` (`--url` / `MODAL_BASE_URL` required) |
| NVIDIA NIM | `nvidia` | `NVIDIA_API_KEY` |
| OpenAI | `openai` | `OPENAI_API_KEY` |
| OpenCode Go | `opencode-go` | `OPENCODE_API_KEY` or `OPENCODE_GO_API_KEY` (optional `OPENCODE_GO_BASE_URL`) |
| OpenRouter | `openrouter` | `OPENROUTER_API_KEY` |
| OrcaRouter | `orcarouter` | `ORCAROUTER_API_KEY` |
| Qwen Cloud / DashScope | `qwen-cloud` | `DASHSCOPE_API_KEY` |
| Refuseless | `refuseless` | `REFUSELESS_API_KEY` (optional `REFUSELESS_BASE_URL`) |
| Respan | `respan` | `RESPAN_API_KEY` (optional `RESPAN_GATEWAY_BASE_URL`) |
| River | `river` | `RIVER_API_KEY` (optional `RIVER_BASE_URL`) |
| Sarvam Token Factory | `sarvam` | `SARVAM_API_KEY` (optional `SARVAM_BASE_URL`, `SARVAM_WIRE_API=responses`) |
| Silk Compute | `silkcompute` | `SILK_API_KEY` (optional `SILK_BASE_URL`) |
| SubQ | `subq` | `SUBQ_API_KEY` (optional `SUBQ_BASE_URL`) |
| Token Harbor | `tokenharbor` | `TOKENHARBOR_API_KEY` (optional `TOKENHARBOR_BASE_URL`) |
| TokenRouter | `tokenrouter` | `TOKENROUTER_API_KEY` (optional `TOKENROUTER_BASE_URL`) |
| Unaligned | `unaligned` | `UNALIGNED_API_KEY` (optional `UNALIGNED_BASE_URL`) |
| Unrestricted | `unrestricted` | `UNRESTRICTED_API_KEY` (optional `UNRESTRICTED_BASE_URL`) |
| Vercel AI Gateway | `vercel` | `AI_GATEWAY_API_KEY` |

</details>

## Common commands

| Command | Purpose |
| --- | --- |
| `/ask`, `/agent`, `/plan` | Switch mode |
| `/identity`, `/developer`, `/hacker` | Switch identity (`developer` ↔ `hacker`) |
| `/goal <condition>` | Run until an evaluator confirms the condition |
| `/provider`, `/model`, `/models` | Switch provider or model (`refresh` bypasses 2-minute cache) |
| `/set`, `/keys`, `/fallback`, `/freeonly` | Manage keys/accounts and fallback |
| `/effort` | Set reasoning effort (`ultra` enables orchestration) |
| `/orchestrator`, `/subagents` | Configure and control subagents |
| `/scope`, `/setup` | Manage engagement scope; install security tools |
| `/mcp`, `/skills`, `/rea` | MCP servers, Agent Skills, Reverse Engineer Anything |
| `/creds`, `/settings`, `/privacy` | Encrypted secrets, preferences, private mode |
| `/jobs`, `/output`, `/changes`, `/prompts` | Jobs, tool output, session diff stats, sent prompts |
| `/compact`, `/context`, `/usage` | Context management and token/cache/quota usage |
| `/history`, `/new`, `/save <name>`, `/minimise` | Session management and detach |
| `/rtk`, `/search`, `/update`, `/help`, `/shortcuts` | Shell compression, web search, updates, help |

Full reference: [guides/commands.md](guides/commands.md). Type `/` for suggestions and `@` to mention files, `@mcp:<server>`, or `@rea`.

## Troubleshooting

Run `clai doctor` first — it checks your OS, UI runtime (Bun/OpenTUI), `node-pty`, keychain, config, provider keys, scope, and installed security tools.

| Problem | Fix |
| --- | --- |
| OpenTUI fails to start or looks broken | Run `clai --classic`, check terminal size is ≥ 60×14, or run `clai doctor` to check Bun. Press `F5` / `/redraw` to repaint. |
| `Shift+Enter` sends instead of inserting a newline | Use `Ctrl+N` or `Alt+Enter`. |
| `Ctrl+I` does not switch identity | Terminal lacks Kitty/CSI-u key reporting. Run `/identity`, `/developer`, or `/hacker`. |
| Provider returns 401 / 429 / quota error | Run `clai keys` / `/set` to check or add keys, `/model refresh` to reload catalog, or `/fallback on`. |
| `clai set` rejects a key on ping | Verify the key/endpoint, or store without validation via `clai set <provider> --skip-ping`. |
| Chrome is open but clai cannot connect | [Enable remote debugging](#connect-your-signed-in-chrome) at `chrome://inspect/#remote-debugging`, then click **Allow** when clai requests access. |
| MCP server fails, 401, or TLS error | Check `/mcp status`; run `/mcp login <server>` or `/mcp setup <server>`. See [MCP troubleshooting](MCP.md#troubleshooting). |
| REA or Ghidra missing / out of memory | Run `/rea engines`; for large binaries set `CLAI_REA_NODE_HEAP_MIB` or `GHIDRA_HEADLESS_MAXMEM`. See [REA.md](REA.md#troubleshooting). |
| `sudo` password prompt keeps failing | Update or delete **Machine sudo password** in `/creds`. |
| Update fails or says staged on Windows | Check [updating](guides/updating.md#troubleshooting). |

## Documentation

| Guide | What it covers |
| --- | --- |
| [Working with clai](guides/usage.md) | Identities, modes, permissions, best setups, goals, subagents, terminals, browser, scope, skills |
| [Providers](PROVIDERS.md) | All 49 providers, account sign-ins, endpoints, rotation, fallback, caching, web search |
| [Commands](guides/commands.md) | Every slash command, CLI flag, mention, and environment variable |
| [MCP](MCP.md) | [Built-in servers](MCP.md#built-in-servers) (`chrome`, `firefox`, `caido`, `zap`), `burp-dast`, `gmail`, custom JSON/OAuth, troubleshooting |
| [REA](REA.md) | Reverse Engineer Anything, portable install, Ghidra/JDK/Hopper/IDA/Kuna, troubleshooting |
| [Persistent sessions](guides/sessions.md) | Detach/resume, SSH, multi-terminal, `sudo clai`, history, compaction |
| [Terminal interface](guides/interface.md) | OpenTUI vs Classic, recommended terminals, shortcuts, paste, search |
| [Configuration & privacy](guides/configuration.md) | `clai config` keys, `/settings`, private mode, retention, `keys.json` vs `/creds` |
| [Updating](guides/updating.md) | `clai update` for binary, Homebrew, npm/Bun/pnpm/Yarn, Scoop, and source |
| [Security skill](guides/security-skill.md) | Using and overriding `clai-superman-skill` |

## Privacy and security

- History, prompts, and logs stay under `~/.clai/` (`clai privacy on` or `--no-history` disables persistence).
- Provider keys/tokens live in `~/.clai/keys.json` (plaintext, `0600` on POSIX) and the OS keyring when available. Freeform secrets in `/creds` use AES-256-GCM encryption.
- Cloud requests send conversation context and relevant tool results to your chosen provider.

See [configuration and privacy](guides/configuration.md) and [SECURITY.md](SECURITY.md) before handling sensitive data.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), report bugs in [Issues](https://github.com/pentoshi007/clai/issues), ask questions in [Discussions](https://github.com/pentoshi007/clai/discussions), and follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

Built by [pentoshi007](https://github.com/pentoshi007) · [MIT License](LICENSE)
