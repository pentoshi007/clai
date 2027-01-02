# Working with clai

[← Back to README](../README.md)

## Identities

| Identity | Use for | Activate |
| --- | --- | --- |
| `developer` (default) | Software engineering, debugging, refactors, builds, tests, browser UI checks | `/developer` · `/identity developer` · `clai --identity developer` |
| `hacker` | Authorized pentesting, bug bounty, VAPT, red team, security audits, reverse engineering | `/hacker` · `/identity hacker` · `clai --identity hacker` |

- Toggle anytime with `/identity` or `Ctrl+I` (requires Kitty/CSI-u keyboard support).
- Set a persistent default with `/identity default hacker` (or `developer`), or `clai config set defaultIdentity hacker`.
- Check the active identity with `/identity status`.
- `hacker` automatically routes substantive security tasks to [`clai-superman-skill`](security-skill.md) and pairs directly with `/scope`, `/setup`, `/mcp caido|zap|burp-dast`, and `/rea`.

## Modes and permissions

| Mode | Purpose |
| --- | --- |
| `agent` (default) | Runs file, shell, browser, terminal, and MCP actions under your permission policy |
| `ask` | Read-only answers and investigation (no mutations, installs, or servers) |
| `plan` | Researches and writes a plan to review with `/view-plan`, run with `/implement`, or drop with `/discard` |

- Switch with `/ask`, `/agent`, `/plan`, or `Shift+Tab` (current session only). Start directly in another mode with `clai --mode ask` or `clai --mode plan`.
- Permissions: fresh configs use **`full-access`**.
  - `/permissions default` prompts before mutating or risky actions.
  - `/permissions auto-allow` allows eligible actions automatically while still confirming out-of-folder or unresolved deletions.
  - `/permissions full-access` runs eligible actions without prompting.
- Press `Ctrl+O` on any approval prompt to inspect the full pending command, arguments, and working directory without approving it.
- These policies govern clai's tools only — they are not an OS sandbox. Hard safety blocks and configured `/scope` rules still apply.

## Best setups

### Developer identity (`developer`)

| Goal | Setup |
| --- | --- |
| **Feature work & debugging** | `developer` + `agent` + `.clai/context.md` + `/rtk on` + `/mcp add context7` (live docs) & `/mcp add github` (`@mcp:context7`, or `/mcp all`) |
| **Large multi-file refactors** | `/plan` → review with `/view-plan` → `/implement` + `/orchestrator on` + `/orchestrator limit 3` (`/orchestrator models` to pick fast vs strong workers; workers share the tree and claim their files) |
| **Walk-away execution** | `agent` + `/permissions auto-allow` (or `full-access`) + `/goal "all tests pass and npm run build exits 0"` + `/minimise` |
| **Web UI & login verification** | `agent` + `agent-browser` + [enable remote debugging and approve the connection](#browser-automation) in your signed-in Chrome |
| **Better research / docs search** | `clai set tavily --from-env TAVILY_API_KEY` + `/search tavily` (or `brave` / `exa` instead of default DuckDuckGo) |
| **Rate-limit resilience** | Add up to 10 keys via `clai set <provider>` + `/fallback on` (+ `/freeonly on` to restrict fallback to free-category providers) |
| **Deep reasoning** | `/effort high` (or `xhigh`/`max`); `/effort ultra` selects the model ceiling and enables orchestration |
| **Remote SSH / mobile check-in** | Save SSH keys and **Machine sudo password** in `/creds` → start clai on the server → `/minimise` → reattach with `clai --resume` |
| **Ephemeral / sensitive repo** | `clai --no-history` or `clai privacy on` |

Quick starter:

```sh
clai --identity developer
```

```text
/rtk on
/search tavily          # optional: stronger web search (or brave / exa)
/mcp add context7       # once: live framework/library docs (add github, notion, etc. as needed)
/mcp all                # enable all live MCP servers for this session
/orchestrator on        # optional: parallel research/implement workers
/plan                   # optional: design and review before editing
```

### Hacker identity (`hacker`)

Run `clai authorize-pentest AGREE` once before active testing. Only test systems you own or have written permission to assess. `hacker` automatically surfaces [`clai-superman-skill`](security-skill.md) for substantive security work.

#### Pre-flight checklist (do this before every engagement)

Setting these up once before your first probe avoids mid-hunt stalls and produces significantly better coverage and results:

1. **Install tools first (`/setup`):** Run `/setup` before starting so all security tools listed in the superman skill's tooling reference are installed/updated for your OS and architecture. Verify anytime with `clai doctor`.
2. **Connect Gmail MCP for auto-reading OTPs & signup links:** Run `/mcp add gmail` once (see [MCP.md#gmail](../MCP.md#gmail)), approve Google sign-in, and confirm with `/mcp tools gmail`. When enabled (`@mcp:gmail` or `/mcp all`), clai reads newest verification emails and spam automatically during sign-up/login flows.
3. **Connect Caido or ZAP proxy MCP:** Start your local proxy first so clai can inspect, search, and replay real captured traffic instead of sending blind requests:
   - **Caido:** Run `/mcp setup caido` (origin `http://127.0.0.1:8080`, local instance token or saved login) → `/mcp tools caido`.
   - **ZAP:** Start ZAP with **MCP Integration** enabled (`NODE_EXTRA_CA_CERTS=... clai` for HTTPS) → `/mcp setup zap` → `/mcp tools zap`.
   - **Activate all live MCPs together:** Run `/mcp all` (or mention `@mcp:caido @mcp:gmail`). Selections stay active for follow-ups until `/mcp off`.
4. **Connect Chrome:** Open `chrome://inspect/#remote-debugging` in the **Default** profile, enable remote debugging and click **Allow** when clai requests access. [Check the profile and test account](#browser-automation) before continuing.
5. **Tune performance, context, and resilience:**
   - `/rtk on` — compresses verbose scanner/CLI output so context lasts longer.
   - `/effort high` (or `xhigh`/`max`) — deeper hypothesis/exploit-chain reasoning; `/effort ultra` picks the model ceiling and enables orchestration automatically.
   - `/orchestrator on` (+ `/orchestrator limit 3–6` and `/orchestrator models`) — runs independent recon, enumeration, and analysis in parallel.
   - `/search tavily` (or `brave` / `exa`) — stronger CVE, advisory, and bypass research than default DuckDuckGo.
   - `/creds` — stores VPN/SSH/test-account credentials and **Machine sudo password** encrypted so privileged commands and terminals never stall on prompts.
   - **Multi-key rotation + `/fallback on`** (`clai set <provider>` up to 10 keys) — prevents rate limits from stopping long hunts; keep one provider/model/endpoint active per session for prompt cache hits (`/usage`).

#### Bug bounty setup

Keep scope tight to program rules, enforce rate/concurrency caps, connect your proxy and mail/browser tooling, and run long hunts without losing context:

```sh
clai authorize-pentest AGREE
clai --identity hacker
```

Inside clai:

```text
/setup                                        # 1. install/update required local scanners & CLIs first
/scope status                                 # 2. copy your session ID for pacing caps via CLI below
/scope add --targets '*.target.example' --exclude '=status.target.example,=blog.target.example'
/mcp setup caido                              # 3. once: or /mcp setup zap (start proxy first)
/mcp add gmail                                # 4. once: auto-read signup links & OTPs
/mcp all                                      # activate all live MCP servers (caido/zap + gmail)
/rtk on                                       # trim noisy scanner/CLI output
/search tavily                                # optional: stronger live research (or brave / exa)
/effort high                                  # or /effort ultra (auto-enables orchestration)
/orchestrator on                              # parallel surface recon/testing
```

From another shell (using the session ID from `/scope status`) to add program pacing limits:

```sh
clai scope new --session '<session-id>' \
  --name 'target-bug-bounty' \
  --targets '*.target.example' \
  --exclude '=status.target.example,=blog.target.example' \
  --max-rate 5 --max-concurrency 2 \
  --note 'Bug bounty program rules'
```

Complement with:
- **Signed-in Chrome:** Follow [browser setup and approval](#browser-automation). Use only an authorized test account, not an unrelated personal login.
- **Backup keys & long runs:** Store multiple API keys (`clai set <provider>`) + `/fallback on`, then detach with `/minimise` and check back with `clai --resume`.
- **Client/mobile targets:** `/rea setup` → `/rea engines` (install Ghidra + JDK 21 for native decompilation) → `@rea inspect ./target.apk` (or Electron app/binary).
- **Avoid rate-limit spikes:** Respect program scanner bans and set `--max-rate` / `--max-concurrency` explicitly (these limit recognized tool dispatches, not raw packets).

#### Pentesting / VAPT setup

Lock the engagement boundaries, window, allowed phases/ports/methods, credentials, and reporting tools before probing:

```sh
clai authorize-pentest AGREE
clai --identity hacker
```

Inside clai, copy your session ID from `/scope status`, then set the full engagement contract from a shell:

```sh
clai scope new --session '<session-id>' \
  --name 'client-vapt-2026' \
  --targets '10.10.0.0/24,=app.client.internal' \
  --exclude '=prod-db.client.internal' \
  --phases recon,enumeration,authentication,exploitation \
  --ports 22,80,443,8080,8443 \
  --methods GET,POST,PUT,DELETE,PATCH \
  --expires '2026-12-31T23:59:59Z' \
  --max-rate 10 --max-concurrency 3 \
  --note 'Signed SOW #1234'
```

Inside clai:

```text
/setup                          # 1. install/update all required local security tools first
/creds                          # 2. store SSH keys, VPN/test creds, and Machine sudo password (encrypted)
/mcp setup caido                # 3. once: or /mcp setup zap, plus /mcp add burp-dast for DAST triage
/mcp add gmail                  # 4. once: auto-read OTPs & verification emails
/mcp all                        # activate all live MCP servers (proxy + gmail + DAST)
/rea setup                      # if scope includes shipped binaries, firmware, APKs, or desktop apps
/rtk on                         # keep noisy tool output compact
/orchestrator on                # parallel recon and evidence gathering
/effort high                    # deeper hypothesis/chain reasoning
/save client-vapt-2026          # name the session for clean handoff/resume
```

- Use interactive terminals (`terminal.start`) for SSH, DB consoles, and REPLs; `/creds` supplies passwords without exposing the machine sudo password to the model.
- Use `clai --no-history` or `clai privacy on` if client policy forbids saving session history locally; otherwise keep `/save` + `/minimise` so multi-day tests resume cleanly.
- Remember `/scope` is not an OS egress firewall — pair with VPN/network isolation on sensitive engagements.

#### Quick security variants

| Engagement type | Key additions |
| --- | --- |
| **API-only assessment** | `/scope` with `--paths` / `--methods` + `/mcp caido` or `/mcp zap` + `curl` for exact framing/diff tests |
| **Code audit / white-box** | `/hacker` + `/plan` + `/orchestrator on` (`clai-superman-skill` handles code/CI review automatically) |
| **Binary / firmware / APK RE** | `/hacker` + `/rea setup` + `/rea engines` → `@rea` (see [REA.md](../REA.md)) |
| **Multi-day unattended hunt** | `/goal "<measurable coverage condition>"` + `/minimise` + multi-key `/fallback on` |

## Goals

`/goal <condition>` keeps clai running turn after turn until an evaluator confirms the condition holds. Write a measurable end state with a verification signal, e.g.:

```text
/goal all tests in test/auth pass and npm run build exits 0
```

| Command | Effect |
| --- | --- |
| `/goal <condition>` | Start a goal immediately (up to 32,000 chars); replaces any previous goal |
| `/goal` | Show condition, elapsed time, turns, tokens, and last evaluator reason |
| `/goal pause` / `/goal resume` | Pause or resume automatic turns (paused time/tokens aren't counted) |
| `/goal clear` | Remove the goal (`stop`, `off`, `reset`, `none`, `cancel` are aliases; `/clear` also removes it) |

- Click the `◎ goal active` / `goal paused` strip above the composer to inspect status.
- Each run allows up to 5 evaluator requests, including retries. If another check would be needed, the goal pauses with the last reason instead of starting a sixth attempt. Use `/goal resume` to grant a fresh set of attempts.
- Auth errors, exhausted credits, unavailable models, and context overflow pause the goal without removing it. Fix the cause, then run `/goal resume`.
- Pressing `Esc`, 3 consecutive turns with no tool calls, or a rate limit pause the goal until your next message. Network/server errors retry after 15 s, 30 s, and 60 s while attempts remain.
- Evaluation waits for Responder jobs and subagents to finish delivering their results. Ordinary background services such as dev servers do not block it. Automatic check-ins start after 30 minutes and back off to 2 hours, at most 3 times.
- In `plan` mode, evaluation pauses until you switch modes.
- Resumed sessions restore active/paused goals without auto-running until you message or run `/goal resume`.

## Subagents and orchestration

Delegation is **off** by default. Turn it on with `/orchestrator on` (or `/effort ultra`).

In both identities, orchestration tells the main agent to establish the baseline and plan for a substantial new task, then delegate suitable assignments as soon as they’re ready. The main agent checks the results. Questions, brief research, quick checks and small edits can stay with the main agent. For example, correcting a report label does not restart a finished assessment.

`/orchestrator off` keeps the selected reasoning effort and makes the main agent work directly. Normal approvals, scope limits and file ownership still apply. A file owned by a running worker must wait until that worker finishes.

| Command | Effect |
| --- | --- |
| `/orchestrator on` / `off` / `status` | Enable, disable, or inspect orchestration |
| `/orchestrator limit <1-15>` | Max concurrent workers (default: `6`) |
| `/orchestrator strategy <auto\|peer\|tiered>` | `auto` uses `peer` on the same model, `tiered` across different models |
| `/orchestrator models` | Configure subagent model choices |
| `/subagents` / `/subagents <id>` | List agents, or open one in its tab |
| `/subagents send <id> <message>` | Message a worker in any state; a settled worker continues in a new attempt |
| `/subagents pause <id>` | Pause a worker and keep its progress |
| `/subagents stop <id>` | Stop a worker (does not roll back edits; `discard` does) |
| `/subagents restart <id>` | Resume an interrupted worker in a new attempt |
| `/subagents discard <id>` | Shared run: revert its recorded edits, keeping files others changed since. Worktree run: drop its held changes |
| `/subagents apply <id>` | Worktree run: merge its held or conflicting changes. Shared run: undo a discard |
| `/subagents rebase <id>` | Worktree run: merge the current project into its checkout and resume it to resolve conflicts |

- Each worker opens in its own tab on the right edge with the same transcript, tool cards, plan pane and composer as the main agent. Tabs are yellow while a worker runs or is paused, green once it completes or stops, and red if it fails. Click a tab or press `Ctrl+PageUp`/`Ctrl+PageDown` to switch; `✖` closes the tab without stopping the worker, and `/subagents` reopens it.
- Type in a worker's tab to message it directly. The worker is told whether a message came from you or from the main agent, and its report always goes back to the main agent. Click the title block above the composer for its ID, model, workspace, limits, status, claims, shared files and changes.
- `/model`, `/models`, `/provider`, `/effort`, `/context` and `/compact` act on the worker whose tab is open. A model chosen there applies from the next step and takes priority over `/orchestrator models`, which stays as the fallback. Mode, identity, goal, plan approval and `/clear` belong to the main agent.
- With many workers the tabs shrink to numbers, then to one row each. Scroll the list with the wheel or its `▲`/`▼` rows.
- **Research** workers are read-only (paused at 150 tool calls if unfinished).
- **Implement** workers edit the project tree directly by default (shared isolation), in and outside Git repos, so the main agent and other workers see their edits right away (paused at 300 tool calls if unfinished).
  - **Claims:** each worker owns the files and folders of its scope. Writing a file nobody owns claims it for that worker (tag `+N claimed`, **Claims** row). A file owned by another running worker is refused with the owner's name, and the worker asks the main agent instead. A worker started with a fixed scope is refused outside it.
  - **Shared files:** up to 8 files that several workers edit together, such as an index, a route table or `package.json`, are never claimed (**Shared** row). Manifests and lockfiles are shared by default. A whole-file write to a file another agent changed since the last read is refused until the file is read again.
  - **Discard reverts:** a shared worker's edits are journaled, both fs tool edits and, in Git repos, shell edits. `/subagents discard <id>` puts the files back and keeps any file someone changed after the worker (`reverted · N kept`, **Kept** row). `/subagents apply <id>` undoes that discard. Shell edits outside Git repos, or after shell tracking switched off because a snapshot took too long, are not journaled and cannot be reverted; the worker is told when that happens.
  - **Worktrees:** a worker started with worktree isolation edits a private Git checkout that merges on completion. In-scope changes merge automatically. Changes outside the scope or in conflict stay held (`held · N outside scope`, **Strays** row) for `/subagents apply`, `rebase` or `discard`. `rebase` merges the current project into the checkout and resumes the worker to resolve the conflicts there, so `apply` never has to write conflict markers into your tree. Worktrees need Git, no submodules and no editable Python install of the project. Dependency folders are linked from the main tree, so worktree workers may not install or remove packages.
  - **Verification lane:** shell commands of shared workers that are not plain inspections, and the main agent's foreground shell commands while shared workers run, take turns per project, so two builds never delete `dist/` or claim a port at the same time. A waiting command shows `Waiting for the verification lane (held by …)`, and its timeout starts once it runs. Inspections, background jobs and Responder jobs never wait.
  - **Git:** workers never run git commands that rewrite the tree, refs or history (`checkout`, `reset`, `commit`, `merge`, `rebase`, `stash`, `push` and similar); they name the step in their report. The main agent is refused them too while shared workers run, so wait for the workers to settle or stop them first.
- Any worker idle for 30 minutes without output pauses automatically and releases its slot.
- A worker running in another clai session of the same project shows `elsewhere · pid <pid>` and accepts no control commands here; manage it from that session.
- The shell rules prevent accidents between agents; they are not a sandbox. A worker's shell command can still write files the rules cannot see, for example with `node -e`, so run trusted project commands only.

## Commands, jobs, interactive terminals, and RTK

- **Parallel commands:** Independent shell checks run concurrently automatically (up to 8 slots based on CPU/memory). Commands sharing files, builds, or ports run sequentially.
- **Background jobs:** Inspect jobs with `/jobs` or `Ctrl+J` and view logs with `/output`. Press `Ctrl+B` on the latest eligible foreground shell command to hand it to Responder without restarting it (in tmux with the default prefix, press `Ctrl+B` twice).
- **Foreground timeouts:** If a monitored `shell.exec` command reaches its deadline (60 seconds by default), clai makes the same handoff automatically. Responder keeps the process and its output, gives the agent a job ID, and delivers the result when the command ends. The agent can stop an unneeded job with `shell.stop`. Use `background:"never"` to stop at the deadline instead. Interactive commands that own the terminal, unmonitored commands, and failed handoffs still time out. Cancellation and permission expiry still apply.
- **Interactive terminals:** clai drives SSH, Python/Metasploit REPLs, debuggers, and DB consoles across turns. For `sudo` and password prompts, store passwords in `/creds` instead of pasting them into scripts.
- **Shell output compression (`/rtk`):** Off by default. Enable with `/rtk on` (`install`, `update`, `status`) to compress eligible foreground shell output and save tokens via [rtk](https://github.com/rtk-ai/rtk).

## Browser automation

In `agent` mode both identities load the `agent-browser` skill on demand. clai includes checksum-verified installers for the native CLI (0.45.1+, no npm needed). The standalone `clai` executable also includes the following commands.

**Use the desktop that runs Chrome.** A cloud VM, Docker container or WSL shell doesn't automatically share your desktop's browser. Run the browser step on the trusted desktop or use the site's official API. Never expose the debugging port publicly.

1. **Enable remote debugging.** In the signed-in **Default** profile of Chrome 144+, paste `chrome://inspect/#remote-debugging` into the address bar, press Enter and enable **Remote debugging**. Keeping Chrome open alone isn't enough. You don't need to restart it.
2. **Approve the connection.** Start a browser task in clai or run `clai browser attach` manually. Click **Allow** in Chrome only for your own request. clai checks the profile in one pinned tab and prints a unique session name. Debugging grants access to signed-in accounts, so turn it off when finished.

   If the prompt doesn't appear, run `clai browser doctor` on the same desktop. It checks prerequisites without opening a browser. For transport failures only, `clai browser attach --use-port` uses the same endpoint file and rechecks the profile. Never retry a denied connection. See [setup](../resources/skills/agent-browser/references/setup.md).
3. Use the returned `NAME` for every command. Do not share session names or switch tabs. Logins are shared across tabs. Example:

   ```sh
   agent-browser --session NAME batch --bail "open https://example.com" "snapshot -i"
   agent-browser --session NAME close
   ```

4. Reuse only the intended test account. For a provisioned test authenticator, `clai browser totp NAME login.example.test '@e2'` checks the live HTTPS host and fills the current ref from an owner-only Base32 key at `~/agent-totp/login.example.test`. No code is printed. Use authorized email verification if available, SMS entry by the user last.
5. A real login does **not** guarantee production CAPTCHA acceptance. Leave a blocked tab open and detach. See [verification](../resources/skills/agent-browser/references/verification.md) for error codes, manual steps and paired Turnstile keys for user-owned isolated tests only.

Static reading stays on `web.fetch`; raw HTTP checks use `curl`. The optional built-in Chrome MCP uses isolated headless Chrome; it is not a same-profile fallback.

## Authorized security testing

Test only systems you own or have written permission to assess. Store the acknowledgement once:

```sh
clai authorize-pentest AGREE
```

Manage target scope per session with `/scope` (`Tab` switches **In scope** and **Excluded**), or inline:

```text
/scope add --targets '=app.example.test,*.lab.example.test' --exclude '*.private.lab.example.test'
/scope status
```

Outside the UI, pass the session ID from `/scope status`:

```sh
clai scope add --session '<session-id>' --targets '=app.example.test,*.lab.example.test' \
  --exclude '*.private.lab.example.test'
clai scope show --session '<session-id>'
```

- Without `--session`, `clai scope` edits the default policy for unbound sessions.
- `/scope add` appends; `/scope set` replaces supplied lists; `/scope new` starts fresh; `/scope clear` disables scoping for the session; `/scope inherit` reverts to default.
- Matching rules: `=host` = exact host only; `*.domain` = subdomains at any depth (not apex; quote in shells); plain domain = apex + subdomains; IPv4/IPv6 and CIDR supported. **Excluded always wins.**
- Public web reads (`web.fetch` / `web.search` page fetches) honor **Excluded** even when **In scope** is empty.
- Optional limits: `--max-rate` (recognized tool dispatches/sec per session), `--max-concurrency`, `--phases`, `--ports`, `--paths`, `--methods`, `--expires`.
- Pair with `/setup` to install/update security tools listed in the superman skill's tooling reference.
- Scope is **not** an OS egress firewall — it cannot inspect traffic from arbitrary scripts, tunnels, or external MCP servers. Use network isolation when you need hard egress enforcement.

## Models, rotation, effort, and usage

- `/provider` switches providers; `/model` switches models; `/models` browses across providers. Add `refresh` to bypass the 2-minute cache.
- `/set` manages up to **10** keys/accounts per provider (select active, disable, reorder). Rate limits, quota, auth, and server errors rotate automatically.
- `/fallback on` enables cross-provider failover (off by default); `/freeonly on` limits fallback to free-category providers.
- `/effort` sets reasoning effort where supported. `/effort ultra` selects the model's highest supported effort and enables orchestration (costs more tokens; switching off disables only orchestration that `ultra` turned on).
- `/usage` shows token counts, cache hit percentages (`Latest main request` vs session total), and supported subscription quotas. Totals are estimates/reported counters, not invoices.

Provider details and env vars: [PROVIDERS.md](../PROVIDERS.md).

## Project context, skills, and MCP

- **Project instructions:** Put repo conventions, architecture notes, and commands in `.clai/context.md` (or `.clai/CLAI.md`).
- **Skills:** Store custom `SKILL.md` playbooks in `.clai/skills/`. Run `/skills list` to inspect or `/skills refresh` to rescan. Invoke explicitly with `skill:<name>`.
- **Bundled skills:** `agent-browser` (browser workflow) and [`clai-superman-skill`](security-skill.md) (security investigation). Local/user/custom skills with the same name override bundled ones.
- **MCP:** Activate configured servers with `@mcp:<server>` (stays active for follow-ups until changed or `/mcp off`). `/mcp all` activates all live servers. Full guide: [MCP.md](../MCP.md).

Minimal `.clai/mcp.json`:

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

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Agent asks before every edit/command | Run `/permissions auto-allow` (or `full-access`). |
| Agent edits files when you only wanted an answer | Switch to `/ask` (or `/plan`). |
| Scope blocks a request unexpectedly | Check `/scope status` — exclusions always override targets, and invalid scope files must be fixed or cleared (`/scope clear`). |
| Goal stopped unexpectedly | Run `/goal` to see the pause/clear reason (auth failure, 3 no-tool turns, rate limit, etc.). |
| Subagent paused before finishing | Open it with `/subagents <id>` and send a message naming the remaining work. |
| Hold/conflict after parallel Git edits | Inspect with `/subagents <id>`, then `/subagents rebase <id>` to let the worker resolve it, `/subagents apply <id>`, or `/subagents discard <id>`. |
| A worker's edits in the shared tree are unwanted | `/subagents discard <id>` reverts them; `/subagents apply <id>` restores them. |
| `Ctrl+B` does nothing in tmux | Press `Ctrl+B` twice (default tmux prefix). |
| `agent-browser` can't attach to Chrome | Run `clai browser doctor` on the desktop. Check [profile, approval and host](#browser-automation); a new browser won't have the same login. |
