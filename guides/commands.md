# Commands

[← Back to README](../README.md)

Run `clai --help` for CLI flags and `clai <command> --help` for a subcommand. In the interactive console, `/help` lists slash commands.

| Slash command | Purpose |
| --- | --- |
| `/ask`, `/agent`, `/plan` | Switch working mode. |
| `/view-plan`, `/implement`, `/discard` | Review, execute, or discard a plan. |
| `/goal [<condition>\|pause\|resume\|clear]` | Keep working until a condition holds; an evaluator checks it after every turn. With no argument, shows the goal's status. See [goals](usage.md#goals). |
| `/provider [name]`, `/model [name\|refresh]`, `/models [refresh] [filter]` | Select providers and models. Fetched model lists are cached for two minutes; `refresh` fetches them again immediately. |
| `/set [provider]`, `/unset [provider]`, `/keys`, `/info [provider]` | Configure provider credentials and inspect provider setup. |
| `/creds` | Manage encrypted freeform credentials and this machine's sudo password. |
| `/effort [level]`, `/reasoning [level]` | Set reasoning effort or open its picker. |
| `/fallback [on\|off]`, `/freeonly [on\|off]` | Configure fallback. |
| `/orchestrator`, `/subagents` | Manage delegation, models, strategy and worker count (`/orchestrator limit 1-6`). Inspect with `/subagents <id>`, steer with `/subagents steer <id> <direction>`, stop, restart with a direction, or apply/discard held changes. |
| `/rtk [on\|off\|status\|install\|update]` | Manage shell output compression. |
| `/rea [install\|setup\|update\|use\|on\|off\|status\|reconnect\|guide\|engines\|<task>]` | Install, update and use [Reverse Engineer Anything](../REA.md); attach it to a prompt with `@rea`. `/rea engines` shows the analysis engines (Ghidra, Hopper, IDA, Kuna) and installs Ghidra or a private JDK on request. |
| `/setup` | Send a normal prompt that checks, installs and updates the security tools listed in the [superman skill's tooling reference](../resources/skills/clai-superman-skill/references/tooling-by-phase.md#tool-inventory-the-setup-list) for this machine; tools unavailable on the OS/architecture are skipped. |
| `/skills [name\|list\|refresh]`, `/mcp` | Manage skills and MCP servers. |
| `/search [provider]`, `/search-provider` | Select the web-search backend. |
| `/scope [status\|edit\|new\|set\|add\|clear\|inherit]` | Inspect or manage this session's [engagement scope](usage.md#authorized-security-testing). |
| `/jobs`, `/output [last\|id\|list]` | Inspect jobs and tool output. |
| `/compact`, `/context`, `/usage` | Manage context and inspect usage. |
| `/history`, `/save <name>`, `/new`, `/prompts`, `/changes` | Browse, name, create, and inspect sessions and file-change totals. |
| `/clear`, `/reset` | Delete the current session or all saved history. |
| `/allow <tool>`, `/disallow <tool>`, `/permissions` | Configure tool permissions. |
| `/cwd <path>` | Change the working directory. |
| `/think`, `/thinking` | Show the last response's thinking. |
| `/privacy` | Manage private mode and clear retained data. |
| `/minimise`, `/minimize`, `/minmize` | Detach this terminal. |
| `/redraw`, `/refresh` | Repaint the screen. |
| `/update`, `/help`, `/shortcuts`, `/exit`, `/quit` | Updates, help, and exit. |

Useful CLI flags:

| Flag | Purpose |
| --- | --- |
| `--mode <ask\|agent\|plan>` | Set the mode for this invocation. |
| `--provider <id>`, `--model <name>` | Override the configured provider or model. |
| `--resume [id]`, `-c`, `--continue` | Resume an interactive session. |
| `--classic`, `--tui`, `--ui <classic\|tui>` | Select the interactive interface. |
| `--no-history` | Disable history persistence for this invocation. |
| `-y`, `--yes` | Auto-confirm eligible tool actions in a one-shot agent run. |
| `--quiet`, `--verbose`, `--show-thinking` | Control one-shot answer, tool output, and reasoning display. |
