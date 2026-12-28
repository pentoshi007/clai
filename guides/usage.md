# Working with clai

[← Back to README](../README.md)

## Modes and permissions

| Mode | Purpose |
| --- | --- |
| `ask` | Questions, explanations, and read-only investigation. This is the initial default. |
| `agent` | Execute tasks with file, shell, and other tools under the configured permission policy. |
| `plan` | Gather evidence and prepare a plan. Review it with `/view-plan`, then use `/implement` to approve execution or `/discard` to remove it. |

Agent mode works directly on focused requests. For complex work it can track tasks without writing a separate plan or pausing for plan approval. The task pane shows a short goal. When a follow-up expands the work, the agent can update that goal and add tasks together, preserving earlier progress and dependencies. Use Plan mode when you want a detailed proposal before execution.

Switch modes with `/ask`, `/agent`, `/plan`, or `Shift+Tab`. A switch applies to the current session only; every new session starts in agent mode. Start in another mode with `clai --mode <mode>`.

Fresh configurations use **full-access** permissions. `/permissions default` enables the more conservative confirmation policy; `/permissions auto-allow` allows eligible actions automatically while retaining confirmation for out-of-folder or unresolved deletions. Explicitly saved permission choices are preserved. Ask/plan restrictions, OS permissions, engagement scope, and hard safety blocks still apply.

When an approval prompt appears, `Ctrl+O` opens the complete pending operation, including its arguments and working directory. Reading the operation does not approve it. These policies govern clai's tool execution; they are not an OS sandbox.

## Goals

`/goal <condition>` keeps clai working until a condition holds, without a prompt for each step. Setting a goal starts a turn immediately with the condition as the directive. After every turn, an evaluator reads the conversation and returns one of these verdicts:

- **Not met**: clai starts another turn and uses the evaluator's reason and suggested next step as guidance.
- **Met**: the goal is cleared and the transcript records it as achieved, with its duration, evaluated turns and token spend.
- **Impossible**: the goal is cleared and the transcript records it as failed, with the reason.
- **Blocked**: the goal pauses when progress needs something only you can provide, such as a decision or credentials.

The evaluator does not run tools. Write the condition as something the conversation can show, with one measurable end state and how to check it, for example `/goal all tests in test/auth pass and npm run lint exits 0`. Conditions can be up to 32,000 characters. The full text is sent once and stays in the conversation; follow-up turns repeat conditions of up to 4,000 characters and refer back to longer ones, resending the full text if compaction removed it. A goal does not change the mode or the permission policy; use agent mode with suitable permissions for unattended work.

| Command | Effect |
| --- | --- |
| `/goal <condition>` | Set the goal, replacing any current one. If a turn is running, the goal starts after it. |
| `/goal` | Show the condition, active time, evaluated turns, tokens spent and the last evaluator reason. After a goal is achieved, shows that goal's result. |
| `/goal pause`, `/goal resume` | Stop or restart automatic turns without clearing the goal. |
| `/goal clear` | Remove the goal. `stop`, `off`, `reset`, `none` and `cancel` are aliases. `/clear` also removes it, and `/new` starts a session without it. |

A strip above the composer shows `◎ goal active` with the elapsed time and evaluated turns, or `goal paused` with how to continue. Click it in either UI to open the status view. Time and tokens spent while the goal is paused are not counted.

The goal pauses and your next message resumes it when you interrupt a goal turn with `Esc`, when three turns in a row make no tool calls, after 50 automatic turns, or after a rate or usage limit. Network and server errors retry after 15 s, 30 s and 60 s, then pause. Authentication failures, exhausted credits, an unavailable model, and context overflow clear the goal; fix the cause and run `/goal` again. `/goal pause` waits for `/goal resume`.

While a subagent or background job runs, evaluation waits and resumes after the result is delivered. After 30 minutes of waiting, clai starts a check-in turn that reviews the running work, then waits twice as long before each later check-in, up to two hours and at most three times until you send a message. Plan mode also defers evaluation until you switch modes.

Resuming a session restores a goal that was still active or paused, along with its active time, evaluated turns and token count. It does not start a turn, or count time, until you send a message or run `/goal resume`. Achieved and cleared goals are not restored. Private mode and `--no-history` keep the goal in memory only.

Evaluation reuses the conversation's prompt cache. The evaluator request repeats the last model request unchanged, with the same tools and reasoning settings, and adds the evaluation question at the end. The question is never written to history, and continuation prompts are appended as hidden messages, so the cached prefix stays the same for the next turn. When no reusable request exists, for example right after compaction or a model switch, clai evaluates a bounded transcript excerpt as a separate background request that uses its own cache key.

## Subagents and background work

Delegation is off by default. Use `/orchestrator on` to allow it and `/subagents` to inspect assignments. Ultra thinking also enables orchestration. The main agent keeps work that determines its next step and delegates only useful independent tasks. Children cannot delegate. `/orchestrator limit 1` saves resources; choose 1–6 concurrent workers per session (default 3). Lowering the limit prevents new starts until capacity is available, without cancelling ongoing work.

- **Research** children gather evidence without editing. They use inspection-only tools. Repeated or failed reads without new evidence, or invalid replies after repair guidance, can pause work early.
- **Implement** children own disjoint files, directories or globs. They can edit and run focused checks in an isolated checkout. Leaving agent mode requests a stop for active implementers and blocks new edits and integrations. Already-started mutations and merges must settle before the child releases its workspace.

Productive work has **no default elapsed-time cutoff**. A fallback pauses a worker after 30 minutes without model output or progress. Individual providers and commands still have their own timeouts. A per-attempt guard pauses research at 150 dispatched calls and implementation at 300. Reused reads don't count. The parent can specify a smaller `maxToolCalls` or an explicit `maxRuntimeMs` when a task has a deadline. Neither budget resets on steering or compaction.

A pause releases the worker slot and reports elapsed time, tool count and recent calls. Use the inspector in either UI to decide what to do next:

- `/subagents steer <id> <direction>` queues one correction for the next safe boundary. It does not reset the budget, interrupt an active edit or expand the scope. An unconsumed direction survives a pause and reload; `/subagents restart <id>` (or `subagent.restart` with `action: "resume"`) consumes it, a newer direction replaces it, and stop or fresh restart clears it.
- `/subagents stop <id>` stops a running child or closes a pause. Stopping is not a rollback.
- `/subagents restart <id> [direction]` starts another attempt. For a pause, name the remaining work, e.g. `Check the caller in router.ts, then report`. Don't repeat the original assignment.

In Git projects each implement child gets a worktree under clai's data directory, including uncommitted and untracked files. Dependency directories such as `node_modules` and `.venv` are linked and ignored `.env` files may be copied. A complete, in-scope change can merge automatically into your working tree without staging it. Inspect held changes before using `/subagents apply <id>` or `/subagents discard <id>`. Apply can write text conflict markers; it cannot override scope checks or resolve every binary or structural conflict. Check the returned status. Merged, discarded and empty worktrees are removed. Outside Git, edits happen in place and shell access is for inspection only. Ownership checks and worktrees are not an OS sandbox; only run trusted project commands.

`/orchestrator strategy` chooses how to split work. **auto** uses **peer** for the same model (including equivalent names across providers) and **tiered** otherwise. In peer mode a child can own a deliverable end to end. In tiered mode the main agent asks for focused evidence or a specified change; it need not launch a second child to use the result.

The parent and each child have separate cache keys. With the same route and capabilities, changes in progress or direction append to history rather than rewriting the stable prompt. Providers determine actual cache hits. Up to three idle conversation checkpoints are kept privately in memory. After eviction or a process restart, recovery uses redacted history and saved summaries where available. Compaction, route or identity changes, and fresh restarts can rebuild context.

Results arrive automatically. `subagent.wait` sleeps without polling until one child (`id`), the first of a subset (`ids`), or any child settles. User input wakes the parent. An optional `timeoutMs` (10 seconds to an hour) ends only the wait, never the child. Use Responder rather than paying for a worker to watch a long command.

The main agent can use `subagent.read` with `view: "tools"`, `"summary"`, `"report"` or `"changes"` to inspect retained evidence by attempt. Controls use the current attempt so stale decisions cannot affect a later run. A directed `subagent.restart` uses `action: "followup"`; other settled attempts support `resume` and `fresh`. Resolve a retained worktree before a fresh restart.

Both terminal UIs show live progress for each foreground command. Independent checks in the same response can run together, with up to eight slots adjusted for available CPU and memory. The model receives the results together in request order, even when a later command finishes first. This does not create background jobs.

For independent checks, use separate `shell.exec` calls with `after:[]`, `cwd` and `timeoutMs`. Common builds, type checks, lint and source tests are recognized even without the hint. A repeated build, overlapping test suite or shared log waits for the previous owner. Use `after:[1]` if the first call **must succeed** (for example, testing built output), or a separate round for scripts that share hidden state, caches or ports. clai cannot infer every side effect of a project script. Unrecognized commands, writes and approval barriers still run separately.

The agent can keep development servers and long commands running as background jobs. Use `/jobs` to inspect them and `/output` to browse output. Conversation-owned interactive terminals support SSH, Python/Metasploit REPLs, debuggers, and database consoles across model turns.

Interactive tools use `terminal.start` → observe the prompt → `terminal.send` → continue from `page.nextCursor` with `terminal.read` → `terminal.close`. Secret input automatically reuses one clearly labeled password supplied by the user (for example, `password: …` or `password is "…"`), including retained credentials after compaction; it never copies passwords into tool arguments. Missing or ambiguous passwords use the local masked modal. `terminal.send` with `kind:"secret", secretSource:"user"` requires a supplied password without prompting; `secretSource:"prompt"` forces masked entry. Use `terminalMode:"required"` for password SSH and readline consoles. A delivered/unknown action must not be resent after a timeout; read its output instead. Retained output remains readable after exit/close, and status reports process outcome and cleanup. On an output gap, use `earliestAvailableCursor` or the saved artifact. Both UIs preserve terminal text, repeated lines, commands/control actions and cursor diagnostics; plain output is a safe linear transcript, not a full-screen terminal emulator.

`terminal.start.deadlineMs` limits startup only (100–120000 ms, default 10000); it does not keep an SSH session alive. Optional `idleTimeoutMs` (1000–86400000) and `lifetimeTimeoutMs` (1000–604800000) control inactivity and total lifetime and are unset by default. Send uses a 25–5000 ms quiet interval (default 250) and 100–120000 ms deadline (default 30000); read waits at most 30000 ms. Finite commands and SSH version/config probes still use `shell.exec`; unattended services use explicit background jobs.

Use `terminal.read` with an optional `maxBytes` to request a smaller page of redacted output. Larger values stop at the session page limit. Plain text keeps a complete first character even if it needs up to three extra bytes. Continue from `nextCursor` while `hasMore` is true. If earlier output was evicted, resume at `earliestAvailableCursor` or use the saved artifact. `terminal.status` and `terminal.list` show the exit code or signal when available.

`/rtk on` optionally compresses eligible foreground shell output through [rtk](https://github.com/rtk-ai/rtk). It is off by default; `/rtk install`, `/rtk update`, and `/rtk status` manage the integration. `/rtk` reports executions and estimated token savings for the current conversation. Each session has its own RTK tracking database, shared by its attachments and retained when resumed; unrelated RTK activity is excluded.

## Authorized security testing

clai can assist with reconnaissance, enumeration, scoped testing, and reporting using installed tools. Test systems you own or have permission to assess.

`clai authorize-pentest AGREE` stores the authorization acknowledgement. Engagement scope is a separate, optional restriction on tool use. Plan mode supports evidence gathering before you approve implementation.

In either terminal UI, open `/scope`, use **Tab** to switch between **In scope** and **Excluded**, then save both lists together. Add both in one command without opening the editor:

```text
/scope add --targets '=app.example.test,*.lab.example.test' --exclude '*.private.lab.example.test'
```

Outside the UI, copy the session ID from `/scope status` and pass it explicitly:

```sh
clai scope add --session '<session-id>' --targets '=app.example.test,*.lab.example.test' \
  --exclude '*.private.lab.example.test'
clai scope show --session '<session-id>'
```

- Session changes survive resume and do not affect other sessions or their default policy. Without `--session`, the standalone `clai scope` command still manages the default for unbound sessions. `/scope add` appends both supplied lists; `/scope set` replaces only the lists supplied. Both keep other restrictions. `/scope new` starts a fresh session policy. `/scope clear` disables scoping for that session; `/scope inherit` resumes using the current default.
- `=host` matches only that host. `*.domain` matches descendants at any depth but not the apex; quote wildcards in shell commands. Plain domains still match the apex and its descendants for compatibility. IPv4/IPv6 addresses and CIDRs are supported. Exclusions win, so you can allow `*.lab.example.test` and exclude `=private.lab.example.test`. The same rule cannot be saved in both lists, even if spelled differently. An HTTP URL in a target list specifies its host only; set port, path, and method restrictions explicitly.
- For ordinary public research, **In scope** is not an allowlist. `web.fetch` and `web.search` result-page fetches honor **Excluded** on hostnames, resolved addresses, and redirects. An empty **Excluded** list adds no public lookup restrictions. The model sees both lists in the current request context. Managed target work still requires authorization; local text containing a URL is not a request to that destination.
- Managed `http.fetch` checks the actual method, destination and DNS addresses before sending each request, including redirects and retries. Name-only scope permits public DNS addresses, subject to exclusions; when IP/CIDR allow rules are present, resolved addresses must also be in scope. Non-public addresses need explicit authorization. Basic loopback development reads still work with remote-only scope unless explicitly excluded; scoped loopback destinations follow their restrictions. An ownership flag does not change scope.
- `--max-rate` limits recognized tool dispatches per second per live session, not packets or individual HTTP redirect hops. `--max-concurrency` limits simultaneous dispatched calls, not the lifetime or internal parallelism of a subprocess. A refusal is not a timeout or a failed target check. Invalid scope configuration must be repaired or explicitly cleared before scoped operations resume.

Scope is not an OS egress firewall. Shell and terminal targets are inferred from text; there is no visibility into arbitrary scripts, existing jobs, tunnels or traffic from external tools and MCP servers. Use network isolation or egress controls when you need an enforceable boundary across all processes. Keep operator infrastructure separate from the authorized target list.

## Models, rotation, and usage

- `/provider` selects a provider; `/model` selects its model; `/models` browses models across providers. A fetched model list is reused for two minutes. `/model refresh` and `/models refresh` fetch it again right away, and a list that could not be fetched is never reused: when a provider is unreachable clai shows its built-in list marked as not live, and the next `/model` tries the provider again.
- `/set` manages up to 10 credentials per provider, including disabled keys and the active key. Applicable authentication, quota, rate-limit, and server failures can trigger rotation.
- `/fallback on` enables cross-provider fallback; it is off by default. `/freeonly on` filters fallback using clai's provider categories. Check the selected model and account's billing terms when controlling spending.
- `/effort` configures reasoning where supported. Qoder uses the selected effort, including `xhigh`, and displays thinking when returned by the model.
- `/effort ultra` requests the highest effort the current model supports (its advertised ceiling, or the highest level that works when support is unknown) and turns orchestration on even if it was off. It costs noticeably more tokens. Choosing another level switches ultra off and turns off the orchestration it enabled; orchestration you enabled yourself stays on.
- Cline discovers context and output limits and reasoning controls from live catalogs, including new models. `/context` shows the input budget; `/effort` offers the published levels or an on/off toggle. See [Cline setup and discovery](../PROVIDERS.md#cline).
- `/usage` shows reported token and cache usage across main turns, subagents, and auxiliary requests. Supported account providers also expose quota or subscription information. Token totals are not a billing invoice.
- **Latest main request** shows the last live main request's cache read percentage when the provider reported both cached and measured input tokens. The table instead divides all reported cache reads by the corresponding measured input across the session. A reported zero counts; missing cache data does not. A warm step can therefore show 99% even when cold starts and large tool results lower the session rate.
- The `agent.prompt.cache` and `subagent.prompt.cache` audit events compare each agent's accepted request with its previous accepted request, not with rejected attempts in between. The first main request after compaction starts a new baseline, so its prefix is `unknown`. Missing fingerprints also produce `unknown`. A matching prefix means the client preserved earlier input, not that the provider reused it. Only provider counters measure actual cache reads.

The [provider guide](../PROVIDERS.md) covers authentication, environment variables, endpoint configuration, and provider-specific behavior. Model catalogs and account access can change; use `/model` and the provider's own dashboard for availability.

## Project context, skills, and MCP

Place project notes in `.clai/context.md` in the working directory to supply architecture, conventions, or testing context. Project skills live under `.clai/skills/` as `SKILL.md` playbooks; `/skills list` shows discovered skills and `/skills refresh` rescans them.

In Agent mode, both identities default to [Agent Browser](https://github.com/vercel-labs/agent-browser) for interactive browsing and live UI checks. Try `Open http://localhost:3000, scroll to the footer and take a screenshot` or select `skill:agent-browser` explicitly. Direct browser requests load the bundled workflow on demand. If a browser is needed later, the agent is instructed to load it then. Ordinary web reading stays on fetch tools. Name another tool when you need a particular browser, diagnostic or test suite.

Loading the skill does not install software. On first use the agent checks for an existing CLI. The [setup guide](../resources/skills/agent-browser/references/setup.md) includes checksum-pinned per-user installers for macOS, Linux and Windows without Node.js or npm. They install under `~/.local/bin` without editing your PATH. Chrome/Chromium is separate; a missing browser may require `agent-browser install`. Normal permission checks apply. Use an isolated session, not your everyday browser profile.

clai ships [`clai-superman-skill`](security-skill.md), an on-demand security investigation library spanning pentesting, vulnerability research, code audits and security operations. The model discovers its description and loads relevant guidance when needed; request it explicitly with `skill:clai-superman-skill`. Project/user/custom skills with the same name override the bundled version. It emphasizes evidence, coverage and productive persistence—not guaranteed findings or endless scanning.

MCP servers can expose local or remote tools. Tools are disabled by default; activate a server with an `@mcp:<server>` prompt mention or enable all configured servers with `/mcp all`. Submitted selections remain available for follow-up prompts until changed or disabled with `/mcp off`. `/mcp` also supports configuration, connection status, authentication, and tool discovery.

Use the picker to add a catalog server or paste its JSON configuration. `/mcp` commands accept server names, `@mcp:<server>` mentions, quoted values, and catalog titles consistently; use `/mcp setup <server>` to update saved values, `/mcp clear <server>` (or `reset`) to forget saved keys and sign-in, `/mcp logout <server>` to clear OAuth tokens, and `/mcp remove <server>` (or `delete`/`rm`) to delete a clai-managed server definition. API keys, OAuth browser sign-in, device codes, and pasted callbacks over SSH are supported. Large tool catalogs are searched on demand, keeping schemas out of repeated model requests. See the [MCP guide](../MCP.md) for setup, authentication, configuration compatibility, and troubleshooting.

Example `.clai/mcp.json`:

```json
{
  "servers": {
    "local": {
      "command": "my-mcp-server",
      "args": ["--root", "${workspaceFolder}"],
      "env": { "MCP_TOKEN": "${env:MCP_TOKEN}" }
    },
    "remote": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:MCP_TOKEN}" }
    }
  }
}
```
