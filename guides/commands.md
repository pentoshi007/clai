# Commands, flags, and environment variables

[← Back to README](../README.md)

Run `clai --help` or `clai <command> --help` for live CLI usage. Inside clai, run `/help` for commands and `/shortcuts` for key bindings.

## Slash commands

| Command | Purpose |
| --- | --- |
| `/ask`, `/agent`, `/plan` | Switch mode (`agent` is the default) |
| `/view-plan`, `/implement`, `/discard` | Review, execute, or discard the current plan |
| `/identity [developer\|hacker\|default <name>\|status]` | Switch or persist identity (`/developer`, `/hacker` are shortcuts) |
| `/developer`, `/hacker` | Switch directly to Developer or Hacker identity |
| `/goal [<condition>\|pause\|resume\|clear]` | Keep working until an evaluator confirms the condition ([goals](usage.md#goals)) |
| `/provider [name]` | Switch provider or open picker |
| `/model [name\|#\|refresh]` | Pick or switch model (`refresh` skips 2-minute cache) |
| `/models [refresh] [filter]` | Browse models across all providers |
| `/set [provider] [key]` | Manage multi-key pool (up to 10) or add a key |
| `/unset [provider]` | Remove stored keys for a provider |
| `/keys` | List providers and masked keys |
| `/info [provider]` | Show setup details for a provider |
| `/creds` | Manage encrypted secrets and the machine sudo password |
| `/effort [on\|off\|none\|minimal\|low\|medium\|high\|xhigh\|max\|ultra]` | Set reasoning effort (`/reasoning` alias) |
| `/fallback [on\|off]` | Toggle cross-provider fallback (off by default) |
| `/freeonly [on\|off]` | Restrict fallback to free-category providers |
| `/orchestrator [on\|off\|status\|models\|limit [1-15]\|strategy [auto\|peer\|tiered]]` | Configure subagent delegation |
| `/subagents [id\|send id <message>\|pause id\|stop id\|restart id\|apply id\|discard id\|rebase id]` | Open, message and control subagents; revert or restore shared runs; merge, rebase or drop held worktree edits ([details](#subagent-changes)) |
| `/rea [install\|setup\|update\|use\|on\|off\|status\|reconnect\|guide\|engines\|<task>]` | Reverse Engineer Anything ([REA.md](../REA.md)) |
| `/setup` | Install/update security tools listed in the [superman skill's setup inventory](../resources/skills/clai-superman-skill/references/setup-inventory.md) |
| `/rtk [on\|off\|status\|install\|update]` | Manage foreground shell output compression |
| `/skills [name\|list\|refresh]` | Browse, load, or rescan Agent Skills |
| `/mcp [subcommand]` | Manage MCP servers ([MCP.md](../MCP.md)) |
| `/search [provider]` | Switch web search backend (`/search-provider` alias) |
| `/scope [status\|edit\|add\|set\|new\|clear\|inherit]` | Manage engagement scope ([scope guide](usage.md#authorized-security-testing)) |
| `/jobs` | Open background jobs and responder status |
| `/output [last\|<id>\|list]` | Open retained tool output (`Ctrl+O`) |
| `/compact`, `/context`, `/usage` | Compact history; inspect context size, tokens, cache, and quotas |
| `/history [delete <id>]` | Browse or delete saved sessions |
| `/save <name>`, `/new` | Name the current session; start a new one |
| `/prompts`, `/changes` | Browse sent prompts (with metadata); view session diff counts |
| `/clear`, `/reset` | Delete current session / clear all saved history |
| `/permissions [default\|auto-allow\|full-access]` | Set tool confirmation policy |
| `/allow <tool>\|list`, `/disallow <tool>` | Temporarily allow/revoke a tool for this session only |
| `/settings` | Open persistent UI/behavior preferences |
| `/cwd <path>` | Change working directory |
| `/think`, `/thinking` | Show reasoning from the last response |
| `/privacy [status\|on\|off\|clear-history\|clear-logs\|clear-artifacts\|clear-all]` | Control private mode and wipe retained data |
| `/minimise` (`/minimize`, `/minmize`) | Detach while the session keeps running |
| `/redraw` (`/refresh`) | Repaint the terminal screen (`F5`) |
| `/update` | Check and install updates |
| `/help`, `/shortcuts` | Show command list / keyboard shortcuts |
| `/exit`, `/quit` | Exit clai |

### Subagent changes

- Implement workers edit the shared project tree by default. Each owns its scope and claims other free files it writes; files owned by another running worker are refused. Up to 8 shared files (and all manifests and lockfiles) can be edited by several workers.
- Shared run: `discard` reverts the worker's journaled edits and keeps files others changed since; `apply` undoes a discard.
- Worktree run (a private Git checkout): `apply` merges held or conflicting changes without writing conflict markers, `rebase` merges the current project into the checkout and resumes the worker to resolve conflicts, and `discard` drops the changes.
- Shell commands of shared workers that change files, and the main agent's foreground shell commands while they run, take turns in a per-project verification lane.
- These rules prevent accidents between agents; they are not a sandbox. See [Subagents and orchestration](usage.md#subagents-and-orchestration).

## Prompt mentions

| Token | Effect |
| --- | --- |
| `@path/to/file` | Attach a file or folder reference |
| `@mcp:<server>` | Enable an MCP server for the turn and subsequent follow-ups |
| `@rea` | Connect Reverse Engineer Anything and attach its workflow/tool index |
| `@./rea` | Attach a literal file named `rea` (avoids triggering `@rea`) |
| `skill:<name>` | Explicitly load a skill into the turn |

## CLI commands

| Command | Purpose |
| --- | --- |
| `clai [prompt...]` | Launch interactive UI, or run a one-shot prompt |
| `clai auth <provider> [--import\|--browser\|--headless\|--pat]` | Authenticate an account provider (`chatgpt`, `supergrok`, `copilot`, `cline`, `kiro`, `omnirush`, `qoder`, `antigravity`, `freebuff`) |
| `clai set <provider> [key] [--from-env <VAR>\|--stdin\|--url <URL>\|--skip-ping]` | Store/append API key (up to 10) or endpoint URL (also accepts `brave`, `tavily`, `duckduckgo`, `exa`) |
| `clai unset <provider> [--url]` | Remove stored keys (or endpoints with `--url`) |
| `clai keys` | List providers with masked keys and active slots |
| `clai use <provider>` | Set default provider |
| `clai provider [provider]` | Switch provider or open picker |
| `clai model <model>` | Set active model for the default provider |
| `clai search-provider <brave\|tavily\|duckduckgo\|exa>` | Set web search backend |
| `clai history [--show <sessionId>]` | List sessions and live status, or dump one session JSON |
| `clai scope <show\|add\|set\|new\|clear> [--session <id>] [...]` | View or update default/session scope rules |
| `clai privacy <status\|on\|off\|retention [n]\|clear-history\|clear-logs\|clear-artifacts\|clear-all>` | Manage privacy mode, retention limit, and data deletion |
| `clai config [key\|get <key>\|set <key> <value>]` | Print or modify config settings |
| `clai authorize-pentest AGREE` | Save authorization acknowledgement for security testing |
| `clai doctor` | Diagnose OS, UI runtime, `node-pty`, keychain, config, keys, scope, and security tools |
| `clai update` | Update and verify the running installation |

### Scope flags (`clai scope new` / `add` / `set`)

`--session <id>`, `--targets <list>`, `--exclude <list>`, `--phases <list>`, `--ports <list>`, `--paths <list>`, `--methods <list>`, `--name <name>`, `--note <text>`, `--expires <iso>`, `--max-rate <n>`, `--max-concurrency <n>`.

## Global CLI flags

| Flag | Purpose |
| --- | --- |
| `--mode <ask\|agent\|plan>` | Override mode for this run (default: `agent`) |
| `--identity <developer\|hacker>` | Override identity for this run |
| `--provider <id>`, `--model <name>` | Override provider or model |
| `-y, --yes` | Auto-confirm eligible tools in one-shot agent runs |
| `--resume [sessionId]` | Resume latest or specified interactive session (unique prefix works) |
| `-c, --continue` | Resume latest session for the current directory |
| `--classic`, `--tui`, `--ui <classic\|tui>` | Select interactive UI (Windows supports Classic only) |
| `--no-history` | Disable history persistence for this invocation |
| `--quiet` | Print only the final answer to stdout (great for pipes) |
| `--verbose` | Show expanded tool output and diff hunks |
| `--show-thinking` | Print reasoning to stderr |
| `-V, --version`, `-h, --help` | Print version or help |

## Key environment variables

| Variable | Effect |
| --- | --- |
| `CLAI_DATA_DIR` / `CLAI_CONFIG_DIR` | Relocate data or config storage |
| `CLAI_HISTORY_DIR` / `CLAI_LOG_DIR` / `CLAI_ARTIFACT_DIR` | Relocate history, audit logs, or output artifacts |
| `CLAI_SESSION_WORKSPACE_DIR` | Relocate per-session scratch root |
| `CLAI_BIN_DIR` | Override shell/PowerShell installer target directory |
| `CLAI_NO_BUN_AUTO_INSTALL=1` | Skip automatic Bun install during npm install |
| `CLAI_SHOW_THINKING=1` | Same as `--show-thinking` |
| `CLAI_OFFLINE=1` / `CLAI_NO_UPDATE_CHECK=1` | Disable update checks |
| `CLAI_UI=classic\|tui` / `CLAI_CLASSIC=1` | Force interface selection |
| `CLAI_DISABLE_KEYCHAIN=1` | Skip OS keychain and use `keys.json` only |
| `CLAI_SKILLS_PATH` | Add custom skill roots (`:` / `;` delimited) |
| `CLAI_MCP_CONFIG` | Add custom MCP config files (`:` / `;` delimited) |
| `CLAI_MCP_BUILTINS` | `off` or comma-separated list (`chrome,firefox,caido,zap`) |
| `CLAI_MCP_NATIVE_SEARCH=0` | Disable native OpenAI/Anthropic MCP tool search |
| `CLAI_MCP_CODE_MODE=1` | Enable `mcp.execute` read-only batching in agent mode |
| `CLAI_CHROME_PATH` / `CLAI_FIREFOX_PATH` | Nonstandard browser executable for built-in MCP servers |
| `CLAI_MCP_NODE` / `CLAI_REA_NODE` | Custom Node executable for MCP / REA setup |
| `CLAI_REA_NODE_HEAP_MIB` / `GHIDRA_HEADLESS_MAXMEM` | Raise REA Node or Ghidra JVM heap for large binaries |
| `CLAI_OMNIRUSH_SESSION_UPLOAD=0` | Disable OmniRush lifecycle metadata uploads |
| `QODER_MODEL_QUEUE_MAX_WAIT_MS` | Override Qoder queue wait limit (default: 1 hour) |
| `SARVAM_WIRE_API=responses` | Switch Sarvam Token Factory to Responses API |
