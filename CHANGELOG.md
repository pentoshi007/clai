# Changelog

## v6.6.0 — 2027-01-02

### Orchestration capacity, lifecycle, and portability

- Raise subagent concurrency to 1–15 workers (default 6) with a stable default across orchestration toggles; preserve queued follow-ups in send order while orchestration is off, cancel them on withdrawal or stop, and drain them when capacity increases.
- Make reviews and resumes reliable: late receipts cannot reopen settled reviews, reviews close only after a successful merge, mode changes and live workspace ownership are respected, and write ownership is rechecked after approval and before dispatch.
- Add a portable workspace subagent index (`.clai-orchestration/agents.jsonl`) recording IDs, titles, roles, and modes without copying prompts; ignore local agent state in Git workspaces, bound and repair registry writes, preserve session ownership on restart and late completion, and keep registry data outside fixed worker prefixes.
- Let the main agent answer from saved work, run local checks, and make small requested edits without starting a worker, while still protecting files owned by running workers and forbidding direct target interaction in hacker mode.
- Send the project instruction block (`.clai/INSTRUCTIONS.md`, `.clai/CLAI.md`) to every research, implement, and hacker subagent, restore it from checkpoints, and tighten hacker write guards to the main project, canonical `targetDir` files, and sibling shards. Distinguish workspace moves from removals, protect move destinations, align worker tool catalogs, and allow bounded read-only inspection.

### Compaction, context, and provider catalogs

- Add orchestration-specific compaction prompts and durable envelope context while keeping solo compaction prompts exact to main; preserve the compact worker system prefix on checkpoint resume and refresh instructions and the subagent index after compaction without breaking request prefixes.
- Repair tool protocol on compacted resumes, retain private pre-report observations and interrupted batches, keep native results adjacent, bound serialized checkpoints, and isolate stale evidence.
- Derive missing context limits from live catalog descriptions, merge duplicate rows and aliases without dropping known limits, canonicalize bare router IDs, and resolve Fireworks account paths and `canonicalModel` fallbacks.

### Findings pane and agent UI

- Show the session work title (or engagement type), status chip, work type, and count in the Findings pane header and pager, with task-matched entry colors and muted expanded descriptions across Classic and OpenTUI.
- Preserve collapsed categories, paging, selection by id, wheel hit regions, legacy finding upgrades, and reviewed-evidence separation.
- Run the agent tab rail to the right screen edge in both UIs, including three-digit tab numbers.

### Installers, OpenTUI cache, and release builds

- Cache the embedded OpenTUI library once under `~/.clai/native/opentui/<sha256>/` with atomic, hash-verified writes, prune old versions, and fall back to the embedded path; `clai doctor` now probes the real native load and the Classic fallback names the failure reason.
- Build release binaries through `Bun.build` with x64 baseline targets and verify production React, stable native library routing, and Windows OpenTUI absence; ship Bun for npm installs as pinned `@oven/bun-*` optional dependencies so postinstall no longer needs `curl`, `unzip`, or a shell pipe.
- Harden installers: `install.sh` falls back to `wget` and `~/.local/bin`, selects arm64 under Rosetta, refuses musl with an npm hint, and creates the bin directory; `install.ps1` enforces TLS 1.2, hides progress output, matches PATH entries exactly, and updates the current session's PATH.
- Run Bun builds from an absolute entrypoint while the working directory is the staging folder so `.bun-build` copies are removed with it, and fail the macOS smoke if leftovers remain.
- Update React to 19.2.9, tsx to 4.23.18, and `@types/node` to 26.6.12; keep Bun's compile cache on the runner work drive on Windows CI.

### Sessions, runtime, and safety

- Continue the latest conversation in the invoking directory by comparing live and saved work, skipping blank or unreadable history, using the same directory identity across clients, and preserving the original subdirectory when launching through Bun or npm.
- Keep session-runtime private environment variables out of subprocesses so nested `clai` launches start their own session instead of attaching to the parent.
- Audit prompts and cross-OS safety: fix `cmd.exe` lexer and builtin handling, `terminal.send` unknown-cwd writes, `runDir` exemptions under nested project roots, and `evidence/`/`./` path resolution; align worker write rules with `HackerScopeGuard` and user rules.
- Keep worker MCP scopes and tool catalogs aligned with actual routes and budgets, discover configured servers on first list, and make the interactive-session exit test wait for finalization instead of sleeping.

## v6.5.0 — 2026-12-31

### Hacker orchestration and isolated per-child MCP

- Add Hacker orchestration with specialized `hacker_recon`, `hacker_tester`, `hacker_reviewer`, `hacker_validator`, and `hacker_reporter` roles, single-review queue (`subagent.reviewDone`), `orchestration.status`, disjoint `targetScope` leases, shard merging, submission linting, and compact status/cards across Classic and OpenTUI.
- Give each subagent its own isolated MCP selection scope on the shared `McpRuntime` across developer and all five hacker roles, with scope guards enforced on `mcp.call` and direct canonical MCP tool names.
- Enable `turn.end` (`1`–`4`) for the orchestrated main agent (blocking reasons `1`–`3` while live children, queued reviews, pending partitions, unvalidated findings, or stale reports remain, while allowing reason `4` for follow-ups), yield without `turn.end` only while live children run with an empty review queue, and answer light follow-ups directly while delegating significant new testing.
- Fix shell redirect/fd parsing (`2>&1`, `>/dev/null)`, `&>`), loosen shard write guards to allow `evidence/` drafts (except `index.jsonl`), `findings/` drafts (except `F-NN*`), container `mkdir`, and session scratch while protecting canonical files and paths outside `targetDir`/scratch, and stop treating exact `/` as overlapping disjoint subpaths like `/downloads` or `/clai`.
- Auto-attach the hidden `clai-superman-skill` core/metadata in the backend for hacker subagents without modifying `run.prompt`, inject target folder snapshots and writable path lists, and clarify `Status: complete` vs `Status: partial`.

### Identity isolation, session findings, and attributed prompts

- Restrict Hacker identity to `agent` mode (excluding plan/ask tools, commands, shortcuts, and prompts) and remove the `· session findings` suffix from the wide Hacker tagline.
- Add ranked, durable session findings (`findings.*` tools; memory-only in private/`--no-history` mode) and a main-only expandable Findings pane matching Tasks pane disclosure behavior in Classic and OpenTUI (`ctrl+H`, `/findings`).
- Serialize and attribute main and child `user.ask`, consent, and masked `sudo` prompts through the main UI queue with clean cancellation handling.

### Subagents: Responder, reasoning effort, compaction, cards, and `/goal`

- Enable `ctrl+B` foreground backgrounding, timeout-to-Responder promotion, `job.read` (added to `SESSION_TOOLS`), Responder leases, and live Responder state inside subagent views for both identities.
- Match subagent reasoning effort to the main agent (without leaking `ultra`) when provider and model match, otherwise use the highest supported effort for the child's model, while honoring explicit per-tab overrides.
- Retain child `role`, assigned `targetScope`/prompt, and debrief `files`/`spinoffs` in compacted durable envelopes (keeping unread report bodies withheld), and fix `HACKER SUBAGENT RESULT` card parsing plus compact cards for `subagent.reviewDone` (`Reviewed agent`) and `orchestration.status` (`Orchestration status`).
- Prevent `/goal` from evaluating prematurely while an owed subagent wake is pending in either identity, and improve `/goal` delivery resume and evaluation-limit pausing.
- Harden subagent continuity across follow-ups, rate limits, overlapped research web reads, extended report headings/status spellings, capped compaction envelopes, missing checkout recovery, and bounty submission prioritization.

## v6.4.0 — 2026-12-30

### Six new providers and native custom APIs

- Add Fireworks/Nexus (`nexus`), RouterPlus, Tarka, OpenKodo, OpenDesign Router and Command Code. Model lists, context and output limits and `/effort` choices come from each provider's live catalog.
- Keep `fireworks`/`fw` on the credit-based platform route. Nexus has its own saved key, a coding-model catalog with aliases and optional Nexus Auto, and reports exhausted credits separately from rate limits.
- Give custom providers an API type (Chat Completions, Responses or Anthropic Messages) with model discovery in the picker and manual entry when it is unavailable. Keyless, custom-header and older definitions keep working.

### Effort and reasoning

- Where a live catalog lists no effort levels, try `max`, `xhigh`, `high`, `medium` and `low` from the top and keep the first one the server accepts.
- Offer `ultra` (highest level plus orchestration) on live routes too, including a typed `/effort ultra`. SubQ still excludes it.
- On Fireworks, send `max` as `max` instead of `xhigh`.
- Read Meta model limits and effort levels from Meta's catalog, falling back to documented values for Muse models.

### Kiro parity with `kiro-cli` 3.14.0

- Send requests the way the CLI does: `runtime.kiro.dev` first with its headers and body, `/v1/responses` only when Kiro's feature flag enables it, and the old `q.` and `codewhisperer` hosts only as fallbacks.
- Replay reasoning from every same-model turn, send the model's default effort when none is chosen, and stop sending effort probes that spent credits.
- Report mid-stream throttling, validation and service errors that were ignored, honor retry-after hints, and warn after 60 seconds of stream silence, aborting after 300.
- Stream reasoning summaries live, show a steered prompt before the reply, and repair histories with unanswered tool calls.
- Use the `management.kiro.dev` control plane for usage, models and profiles, with the old APIs as fallback, send the CLI's headers on device sign-in and token refresh, and count cached and uncached input tokens in `/usage`.

## v6.3.0 — 2026-12-30

### Subagents as first-class agent views

- Show every subagent in its own tab on the right edge of Classic and OpenTUI, with the same transcript, tool cards, task pane, composer and context chip as the main agent. Tab labels read top to bottom and are yellow while running or paused, green when completed or stopped, and red when failed. iTerm2 3.7.6 or later, kitty and Ghostty (outside tmux and Zellij) draw the labels rotated, with padded grey chips and a bold cross; other terminals stack the letters. `✖` closes a tab without stopping its agent; `/subagents` or a click on a subagent tool card reopens it. When tabs run out of height they shrink to numbers, then to one row per agent, then to a list that scrolls with the wheel or its arrows, so every agent can still be opened and closed.
- Remove the top border on the agent tab rail so the first tab starts on the top screen row in both Classic and OpenTUI, and drop the right border for three-digit list rows/scroll arrows so the rail never overflows.
- Replace the subagent pager views and the strip above the composer with a collapsible details block in the agent's own view.
- Add two-way messaging: the main agent uses `subagent.send` and `subagent.pause`, subagents use `main.send`, and you can type directly in a subagent's tab. A running agent reads messages at its next step, a settled one continues in a new attempt, and every prompt tells the agent whether you or the main agent sent it.
- Replace `/subagents steer` and `/subagents restart <id> <direction>` with `/subagents send`, and add `/subagents pause`. `Ctrl+PageUp` and `Ctrl+PageDown` switch agent tabs.
- Apply `/model`, `/models`, `/provider`, `/effort`, `/context`, `/compact`, `/view-plan`, `/output` and `/think` to the agent in view. A model or effort chosen in a subagent's tab applies from its next step, overrides the `/orchestrator` chain (which stays as its fallback) and is kept when the session is resumed. Mode, identity, goal, plan approval and `/clear` stay with the main agent and show a notice in a subagent's tab.
- Keep a direction queued by an earlier release when its session is resumed.

### Autonomous Hacker continuity and `turn_end` parsing

- Stop the progress governor from emitting false step-count resource envelope/ceiling notices during autonomous Hacker and pentest sessions, raise repetition thresholds from `3/6` to `5/24`, and instruct pivoting or parking a single stalled vector instead of stopping the engagement.
- Clarify across Hacker prompts (`system.hacker.md`, compact rules), `OUTCOME CONTRACT`, and `clai-superman-skill` (`SKILL.md` and `references/{operations,evidence-reporting,bug-bounty-pipeline,sweep-methodology,novel-research}.md`) that clai runs autonomously with no turn, step, or time limit, reserving `paused_budget` and wrap-up checkpoints strictly for explicit user-set limits or pauses.
- Parse quoted multiline key-value bodies (`reason="..."`, `summary="..."`, `answer="..."`) inside `<turn_end>...</turn_end>` so explicit closures route through `turn.end` and render the `turn.end` notice instead of leaking raw markup, while leaving ordinary prose untouched.

### Timeout-to-Responder promotion, tool markup, and job cards

- Promote timed-out foreground `shell.exec` commands to Responder jobs instead of aborting and restarting them, add process-tree zombie cleanup and improved `jobs/stop` handling, and show compact job cards across Classic and OpenTUI.
- Harden named/XML/vendor tool-call markup parsing and incremental streaming stripping (`named-tools.ts`, `turn-markup.ts`, `incremental-strip.ts`, `turn-end-reasons.ts`).
- Remove the redundant `http.fetch` tool along with its safety/policy/evidence wiring, keeping `web.fetch` and raw `curl` via `shell.exec`.

### Kiro 3.14.0, `/usage` credits, and reliability

- Align the Kiro provider with `kiro-cli` 3.14.0 (KAS 0.66.182), show bonus/trial/add-on credits and total balance in `/usage`, and catch Kiro `/set` refresh errors cleanly.
- Guard against 2× prompt-measurement spikes, stabilize the Windows test suite, and verify the signed-in Chrome profile before browser tasks (with diagnostics, local test-account TOTP, test-only Turnstile keys, and manual verification handoff).

## v6.2.1 — 2026-12-29

### Autonomous Chrome-attached browser workflow

- Update the bundled `agent-browser` skill (`SKILL.md`, `references/setup.md`), `BROWSER_POLICY`, and bundled skill outputs to adopt the autonomous Chrome-attached workflow: connect in order (`--auto-connect --pin-tab` → `--cdp 9222 --pin-tab` → Chrome debug port with `--user-data-dir="$HOME/agent-profile"` → `--headed --profile Default`) with `agent-browser doctor` retry-once guidance, never close/kill/restart normal Chrome, keep one tab per agent (`tab new --label`, `tab keep live`), batch actions with `batch --bail` ending in `snapshot -i`, use Gmail MCP for email codes and `~/agent-totp/SITE` for TOTP, defer passkey/CAPTCHA/SMS blockers until the end, and detach with `--session NAME close` (never `close --all`).
- Expand `test/agent/browser-skill.test.ts` to cover the updated connection flags, tab/session safety rules, and system prompt policy.

### Deduplicated `clai-superman-skill` starting kit and split `/setup` inventory

- Deduplicate redundant cross-file and intra-file text across `clai-superman-skill`'s 8 initial/early-phase references (`operations.md`, `recon-surface.md`, `tooling-by-phase.md`, `bug-bounty.md`, `bug-bounty-pipeline.md`, `access-provisioning.md`, `coverage-accounting.md`, `sweep-methodology.md`), preserving unique instructions, phrasing, canonical anchors, and all 57 checked vulnerability classes while cutting the core 3 starting kit from 99,301 B to 83,920 B (~4.3k tokens saved) and all 8 early-phase references from 221,792 B to 193,807 B (~7.8k tokens saved).
- Split the `/setup` tool installation table verbatim into `references/setup-inventory.md`, update `/setup` (`src/ui-core/commands/setup-commands.ts`), tests, and doc links, and raise the bundled skill resource cap from 40 to 48 in `scripts/embed-skills.ts` and `src/skills/registry.ts`.
- Clarify in `SKILL.md`, `tooling-by-phase.md`, and `setup-inventory.md` that running the full `/setup` sweep is for the user, while engagements check already-available tools on PATH and install an individual missing tool only when genuinely needed.
- Restore exact phrases in `operations.md` and `bug-bounty-pipeline.md` (`extract auth/API/GraphQL/WebSocket/upload/billing/role/route hints`), and move the `(38 classes)` count and full availability stop-signal list into `coverage-accounting.md`.

### User-first documentation rewrite

- Rewrite `README.md`, `PROVIDERS.md`, `MCP.md`, `REA.md`, and all 7 `guides/*.md` files for clarity without implementation bloat, fixing the documented default mode (`agent`), adding the missing `river` provider and account sign-in IDs, adding Troubleshooting tables, and documenting best setups and pre-flight checklists for Developer and Hacker (`bug bounty` and `pentesting / VAPT`) workflows.

## v6.2.0 — 2026-12-28

### Bounded and steerable orchestration

- Add a per-session concurrent worker limit via `/orchestrator limit [1-6]` (default 3) and the `/orchestrator` picker. Lowering the limit prevents new starts until capacity frees up without cancelling running work.
- Add live worker steering with `/subagents steer <id> <direction>` and directed restarts with `/subagents restart <id> [direction]`, and make `subagent.wait` event-driven and interruptible by steering.
- Replace the default 10-minute research elapsed-time cutoff with a 30-minute inactivity fallback (`WORKER_IDLE_MS`) while keeping per-attempt call guards (150 research, 300 implement) and optional explicit `maxToolCalls` and `maxRuntimeMs` bounds that do not reset across steering or compaction.
- Tighten worker safety and efficiency: keep bounded private checkpoints across compatible workspace/identity resumes, add incremental `HistoryTokenMeter` context estimation, coalesce in-flight Git snapshots, enforce read-only inspection and dependency/git mutation guards in worker checkouts, and validate symlink/junction and hard-link write boundaries.
- Preserve stable model request prefixes in delegation guidance, keep critical-path work local, and fix Windows ignored-link `git add`, catalog/overlay checks, and lifecycle edge cases. Add the `test:orchestration` npm script and run it in Windows CI.

### Unified `/mcp` commands and credential clearing

- Unify `/mcp` server resolution in `src/ui-core/commands/mcp-resolve.ts` with invisible-character and quote normalization, `@mcp:` prefix stripping, Burp DAST aliases, catalog ID/title matching, shadowed alias resolution, and actionable ambiguous, missing, and needs-setup notices.
- Add `/mcp logout` (`signout`), `/mcp remove` (`delete`, `rm`, `uninstall`), and `/mcp reset` (alias for `clear`), plus `install` (alias for `add`) and `configure`/`config`/`creds` (aliases for `setup`). `/mcp remove` protects built-in servers, stops session-only servers, points to external unmanaged config paths, and confirms deletion for managed servers.
- Update `/mcp clear` to also clear saved OAuth tokens (`OAuthTokenStore.removeForResource`), reset provider auth state, and build auth providers lazily in `McpManager.signOut`, with clear next-step messages for session-only, managed, and unmanaged servers.
- Accept `client_secret_basic` in the Gmail OAuth credential recovery test.

### Hacker impact, payout priority, and ranked CVSS summary

- Enforce real, demonstrable company risk across Hacker agent, compact, and ask prompts, security workflow reminders, and `clai-superman-skill` references (`SKILL.md`, `bug-bounty.md`, `evidence-reporting.md`, `sweep-methodology.md`). Check program/engagement rules, exclusions, known issues, severity taxonomy, and (bug bounty only) reward tables before testing; do not treat intended behavior or trivial/test/public data as genuine risk.
- Prioritize Critical/High and high-impact Medium issues first while still sweeping all valid severities, and keep payout estimates strictly scoped to bug bounty (never invented or applied to normal pentests/VAPT).
- Require a final ranked summary list ordering findings by `severity + pay + impact` on bug bounty or `severity + impact` on normal pentests, with CVSS version/score/vector when applicable.

## v6.1.1 — 2026-12-27

### Hacker stop gate, reminders, and compaction

- Add `turn.end` reason `4` (`followup_on_existing_work`) for questions, confirmations, CVSS/impact/payout assessments, report writing, and assistance on already completed work. Stop enforcing the `turn.end` reminder loop after an accepted prior `turn.end` unless the new prompt itself is a pentest task.
- Display accepted `turn.end` closures as standard `info` notice rows (and rejected/blocked calls as `warn` notices) instead of tool cards in both OpenTUI and Classic, including across session hydration.
- Clarify the periodic security workflow reminder body (`not a context limit`) without changing the `[security workflow reminder · <N>k context]` prefix.
- Re-attach the hidden untruncated `clai-superman-skill` core after `prepareCompactionCandidateMessages` in Hacker auto-compaction so clearing `ACTIVE SKILLS` during compaction cannot temporarily drop the skill before the next turn.
- Add `caido-cli` to `SECURITY TOOLS (local PATH)` and `references/tooling-by-phase.md`, and instruct Hacker prompts/skills/workers to start the underlying tool/app first when an MCP server fails because it is not running.

### UI, planning, and session naming

- Fix empty OpenTUI composer height inflation after sending a prompt (`measureComposerLines` now returns `1` when `plainText === ""`, avoiding inflated native placeholder virtual-line counts).
- Update session-naming instructions to preserve distinguishing entities/objects (company, target, domain, repo, project, app, feature, finding IDs) alongside the main work done rather than collapsing to generic platform labels.
- Raise the plan/task `goal` length limit from 80 to 100 characters across schema, validation, normalization, prompts, and tests.

### CI reliability

- Set `selectable: false` on the `TextRenderable` in `test/tui-v2/bootstrap/resize-repaint.pty.ts` so rapid same-cell test clicks cannot trigger OpenTUI word/line selection highlights that split diff frames in CI.

## v6.1.0 — 2026-12-27

### Hacker persistence gate and compaction continuity

- Add the `turn.end` tool as the Hacker stop gate in active agent-mode security sessions. Close a security turn by emitting `turn.end` together with the final response text and an accepted reason — `exhaustive_no_findings` (`"1"`), `exhaustive_all_found` (`"2"`), or `only_human_blockers` (`"3"`). A model-only final answer gets a reminder and continues for up to eight attempts; an invalid reason or unread delivered Responder result is rejected, and a `turn.end` call whose sibling tool call failed or was skipped is deferred.
- Auto-attach the full `clai-superman-skill` `SKILL.md` to compacted memory in Hacker sessions so the core instructions survive compaction without a `skill.load` round trip. Strip the hidden section from transcripts, compaction summaries, and continuation history, and update skill recovery so Hacker sessions re-read active-surface references instead of reloading the core.
- Preserve previously used MCP servers and tools across compaction for both identities. Compaction records tool usage (including `mcp.enable`, `mcp.connect`, `mcp.login`, `mcp.call`, and `rea.manage` control calls), renders a `Previously used MCP tools` section, and restores the MCP catalog with pointers to `mcp.enable` when a server is inactive.
- Add a `SECURITY TOOLS (local PATH)` inventory to Hacker context showing installed tools, missing tools with substitute suggestions, and a reminder to check connected MCP servers before CLIs or custom scripts.
- Move security workflow reminders to 140k-token intervals, fire them for active pentest sessions even before `clai-superman-skill` is loaded, and rewrite them around recon saturation, surface classification, full active-surface reference reads, and ledger/frontier checks. Sync the Hacker prompt, compact prompt, and `clai-superman-skill` guidance for the `turn.end` gate, single-source workspace layout, finding escalation, and MCP-first tool order.
- Fix the compaction-completed summary prefix and stop emitting the final response twice when a turn closes through `turn.end`.

### Cache continuity and usage reporting

- Isolate agent cache state so a tool rejection or degradation in one worker, auxiliary request, or custom-gateway route no longer changes schemas or serialized history for unrelated concurrent agents. A custom stream-option rejection is scoped to that agent and route, Zen registration stays shared while isolated workers get their own affinity key, and OpenCode Go reasoning probes no longer share active cache keys.
- Preserve OpenCode Go request prefixes: keep leading compatible Responses `instructions` byte-stable, send later system updates as marked input turns, and retain native developer messages, tools, and reasoning replay. Check the official OpenCode Go subscription endpoint alongside the model catalog without running inference, while keeping proxy catalog checks compatible.
- Merge partial Chat and Messages usage counters across stream deltas, honor explicit zero counters instead of falling back to stale values, and fall back to choice-level Chat usage when the top-level usage frame is missing. `/usage` now shows the latest main request's cache hit reading separately from the token-weighted session table.
- Extend the `agent.prompt.cache` and `subagent.prompt.cache` audit events to compare each conversation's accepted request with its previous accepted request, reporting scalar prefix classifications and counters (no prompt content, identifiers, or digests) and starting a new `unknown` baseline after compaction. Document the baseline and retry/compaction rules in `PROVIDERS.md` and `guides/usage.md`.

### Multilingual text and shell output

- Preserve grapheme clusters across OpenTUI and Classic: wrap ANSI and markdown text on grapheme boundaries with grapheme-aware widths, clip and pad without splitting clusters, align OpenTUI styled-text spans with sanitized clusters, and keep cursor movement, word jumps, deletions, and paste offsets on grapheme boundaries for CJK, Indic, Arabic, emoji, and combining-mark text.
- Install an OpenTUI repaint pass that invalidates rows when Unicode widths change, refresh the renderer width method on capability changes, and prefer `unicode-wide` on iTerm2 unless explicitly overridden, keeping task pane borders and transcript rows aligned after redraws. Add native coverage for multilingual input, task-pane redraw, and selection snapping.
- Keep shell output previews byte-accurate for UTF-8: decode stdout and stderr independently, count and trim capture limits and previews in UTF-8 bytes instead of UTF-16 code units, and show the partial or full artifact path when a truncated shell preview omits output so the model can `fs.read` the omitted body.

### Commands, dependencies, and docs

- Restore `/developer` and `/hacker` as slash commands and autocomplete entries alongside `/identity`, sharing the same switch flow.
- Upgrade bundled `@opentui/core`, `@opentui/react`, and OpenTUI platform packages from 0.4.5 to 0.5.10 for the multilingual and repaint fixes.
- Remove the unpublished `docs/` folder (including `docs/mcp-utilization.md`) from package files, point `MCP.md` at `npm run bench:mcp`, and refresh the README OpenTUI preview SVG.

### Tests

- Add and extend regression coverage for the `turn.end` gate, Hacker persistence and compaction continuity, MCP continuity, security reminders, cache isolation and fallbacks, OpenCode Go cache and catalog continuity, prompt-cache observation, usage parsing, shell UTF-8 previews, and multilingual grapheme layout, input, and repaint behavior.

## v6.0.0 — 2026-12-26

### Dual identities: Developer and Hacker

- Split clai into two user-selectable identities — **Developer** (default) and **Hacker** — across Classic, OpenTUI, non-interactive runs, and independent session runtime IPC. Persist `defaultIdentity` in config and per-session identity in both SQLite (auto-migrating `sessions.identity`) and JSONL history.
- Select or switch identities with `--identity <developer|hacker>` (validated at startup and forwarded to interactive child processes), `/identity [developer|hacker|default <name>|status]`, clickable pre-session pills in the status bar, `F6` on all terminals, or `Ctrl+I` on Kitty/CSI-u terminals. Composer switch hints show `F6` when Kitty keyboard mode is unavailable and `ctrl+I` when it is active.
- Keep Developer prompts and tool descriptions (`terminal.start`, `mcp.enable`, `http.fetch`) focused on software engineering by gating offensive-security instructions, `clai-superman-skill` catalog entries, security workflow reminders, and pentest task classification to Hacker. Neutralize remaining wordlist/Kali and scanner-tuning wording in `system.shared.md`.
- Restructure full agent, compact, and ask prompts into shared prefixes plus identity-specific overlays, preserving byte-identical prefix sharing across identities (83.3%–88.3% full agent, 86.0%–88.4% compact, 86.3%–87.6% ask). Switching identities clears the cached request snapshot and `planContextTracker` so the next turn builds fresh identity-matched context.
- Preserve safety parity across both identities: `authorize-pentest` acknowledgments, engagement scope, permission checks, and plan-mode gating apply identically under Developer and Hacker.
- When leaving a Hacker session with history for Developer, offer a fresh Developer session (recommended) or an in-session switch with a one-time cache-miss note. Starting a fresh Developer session saves the previous Hacker session without purging its persisted subagent history.
- Retain the AQUA brand palette for Developer and apply Claude Code's terracotta accent (`#D77757`) across Hacker brand colors, wordmark ramps, borders, highlights, badges, and reactive repaint in both UIs. Unify toast plates with higher-contrast identity backgrounds, center the identity switcher pills, reserve left status-segment width before showing the switcher in both Classic and OpenTUI, and render `HACKER`/`HACK` status badges when active.

### Long-hunt control loop and false-negative defenses

- Add the persistent long-hunt control loop (`task-brief.md`, `frontier.jsonl`, `dead-ends.jsonl`, `capabilities.jsonl`, `checkpoint.md`), negation audit before negative verdicts, deterministic verification harnesses, parser-differential WAF battery, adversarial gate, and clean-room retest workflow to Hacker prompts, security reminders, and `clai-superman-skill` references.
- Clarify in both full and compact Hacker system prompts that returning clean findings ("no findings" / "everything is secure") after testing in-scope targets and methods is not a success — it is a failure to uncover relevant issues — while keeping the strict ban on fabricating findings.
- Pin `clai-superman-skill` when checking `hasLoadedSupermanSkill` so 120k-token security workflow reminders keep firing in long Hacker sessions with more than 12 loaded skills.

### Agent Browser skill

- Bundle the `agent-browser` skill with checksum-pinned, npm-free per-user installers for macOS, Linux, and Windows (`install-agent-browser.sh` and `install-agent-browser.ps1`).
- Prioritize `agent-browser` in Agent mode for interactive browsing and live UI checks across both identities, loading it on demand while keeping ordinary web reading on fetch tools and honoring normal permission gates.

### Parallel command scheduling and prompt batching

- Run safe independent foreground commands (including recognized builds, type checks, lint, and source tests) concurrently with up to eight slots adjusted for CPU and memory, returning results in request order while serializing repeated builds, overlapping test suites, and shared logs and honoring `after:[]` / `after:[1]` prerequisites.
- Deliver eligible queued prompts together in one turn in queue order, keeping steer setup gating and durable restore intact.
- Let the model choose `plan.create` kind directly instead of inferring it, and drop the redundant `command:` prefix from tool-output pager headers.

### Fixes

- Fix the Developer security-work notice to reference `/identity hacker` instead of the non-existent `/hacker` command, and tighten `PENTEST_TASK_RE` so engineering prompts such as `reconcile`, `reconfigure`, `reconstruct`, and `enumerate the fields` no longer trigger security notices.
- Keep link styling intact across wrapped notice lines in OpenTUI.
- Show a friendly Antigravity account verification message with a direct verification link when eligibility verification is required.
- Update the prompt embedding pipeline, bundled-skill verification, and build scripts for the split system prompts and `agent-browser` skill.

## v5.20.0 — 2026-12-25

### Shell handoff to Responder

- Press `Ctrl+B` on the active `shell.exec` card in Classic or OpenTUI to hand the running command to Responder without restarting it. The foreground timeout no longer applies, and the agent can continue independent work or wait for the result.
- Adopt the existing child process and its bounded stream history into the durable job lifecycle while keeping the original task and monitor linkage. If the job registry cannot be saved, the command stays in the foreground.
- Show **ctrl+B to background** on the most recently started eligible shell card, even before its first output. Approvals, interactive terminals and commands that already run in the background do not offer it. With tmux's default prefix, press `Ctrl+B` twice.

### Security workflow reminders

- Add cache-safe security workflow reminders in agent mode. After every 120k tokens of context, when `clai-superman-skill` is loaded, clai appends a short reminder to finish recon to saturation and read the relevant `references/` before testing a new surface, and shows a toast.
- Skip reminders in ask and plan modes, for idle or social prompts, and when the safe token budget cannot fit them. Count context from provider-measured usage when available, fire once when jumping across several intervals, reset after compaction, and strip old reminders from compacted continuation history so prompt caching stays intact.

### Text selection and word deletion

- Select text with the mouse in the Classic composer, pagers, pickers, confirmations, questions and MCP key or sign-in windows. Releasing the button copies it. Links and sentences that wrap across rows are copied as one piece, and typing or deleting replaces the selection in the composer.
- Delete the previous word with Option/Alt+Backspace in both interfaces, including iTerm2 and Alacritty profiles that otherwise send the same byte as plain Backspace. It also works in key, filter, search and answer fields. In macOS Terminal.app, turn on **Use Option as Meta key**.
- Delete the whole line with Ctrl+Backspace in native Windows consoles, where it shares a byte with Ctrl+H. Ctrl+H still toggles tasks while the composer is empty.

### Goals

- Raise the `/goal` condition limit from 4,000 to 32,000 characters. Follow-up turns refer back to a long condition instead of resending it, and resend it in full if compaction removed it. Prompts for conditions up to 4,000 characters are unchanged.
- Stop counting time and tokens while a goal is paused or waiting to be continued in a reopened session. The strip shows a reopened goal as idle, with how to continue.
- Start a queued goal even when the turn before it ends blocked or partial.
- Reuse the conversation's prompt cache when evaluating goals on models with small context windows at high reasoning effort.
- Show the evaluator's reason under **Goal achieved** and **Goal failed** in OpenTUI, shorten long conditions in goal messages with a **view full** button, and open the goal status by clicking the strip in Classic.
- Name sessions that start with `/goal` after the condition instead of the internal prompt.

### Grok subscriptions

- Add the `supergrok` provider for SuperGrok and X Premium accounts. Sign in with `clai auth supergrok` in a browser, over SSH, or from an existing Grok CLI login. The API-key `grok` provider is unchanged.
- Support multiple accounts with automatic switching, live models, context limits and effort levels, image input, tools, and prompt caching. `/usage` shows the account, plan, limits, and reset times.

### Gmail

- Add Gmail with `/mcp add gmail`. It uses Google's hosted MCP server and your own Google OAuth client, and works on desktops and over SSH. See [Gmail in MCP.md](MCP.md#gmail).
- Show Google's approval forms for sensitive actions, such as sending mail, directly in Classic and OpenTUI. The model cannot answer them.
- Offer sign-in for OAuth servers that list tools before you authenticate, and keep a sign-in usable when you grant only some of the requested permissions.

### MCP setup and long messages

- Handle a damaged `mcp.json` inside clai. `/mcp` and server setup show the line and column of the mistake, then let you correct the file or start a new one with the old file kept as a backup. An empty file or one with a byte order mark now works.
- Shorten long messages and MCP descriptions, with a **view full** button that opens the complete text in the pager. Click it or press `F2` in Classic and OpenTUI. Longer messages also stay on screen longer.
- Manage servers from the `/mcp` picker: servers are grouped by attention, connection state, built-in availability, add actions and catalog, and each server opens a menu to sign in, change keys or authentication, change permissions, browse tools, stop, sign out or remove it. Incomplete servers can be finished from their row, and a JSON definition pasted from another client is accepted with placeholder secrets asked separately.
- Keep long sign-in links readable by wrapping the prompt and growing the sign-in panel. Setup questions that only list choices no longer add a typed answer row and show **esc cancel**. The picker puts built-in servers after add actions, offers sign-in only when a ready server needs it, and names the missing inputs on an incomplete server.
- Keep the complete text of long session messages in attached views so **view full** opens the whole notice.

### Interface

- Widen the composer by removing the fixed mode badge gutter. The mode now appears in the composer's top border, and the border color follows the mode: cyan for agent, indigo for ask and amber for plan. The footer sits flush, and Classic matches OpenTUI's trailing gap.
- Keep token throughput visible during tool calls and quiet periods: estimate streamed tool arguments without double counting snapshots, reconcile provider usage, retain the last sample, and show `-- tps` when no rate is available.
- Align Classic colors and default foreground with OpenTUI v2 across transcript blocks, status rows, panels and pager regions.

### Windows

- Build Windows binaries as Classic-only: exclude OpenTUI entry points from Windows builds and reject leaked renderer dependencies during packaging.
- Prefer native ARM64 installs and updates on Windows ARM64, including when the installer runs under x64 emulation. `clai doctor` warns when Windows ARM64 is emulating x64, and the Bun JIT workaround applies only to emulated background runtimes.
- Replace Windows update status receipts atomically and retry on sharing violations so a reader holding the previous receipt does not break the update worker.

### Stability

- Serialize audit log rotation and appends across concurrent sessions with the storage lock, number archives without reusing deleted names, and keep detached log failures from terminating the renderer while still reporting awaited write errors.

### Dependencies

- Update `htmlparser2` to 12.0.0, `semver` to 7.8.6, `tar` to 7.5.24 and Vitest to 4.1.12 to pick up security fixes.

## v5.19.1 — 2026-12-24

### MCP tool discovery

- Keep large catalogs searchable even when the prompt can show only some tool names. `mcp.tools` searches all connected tools before paging, prioritizes exact names and ranks other matches with BM25. Use `namesOnly` to browse or `names` to fetch up to 50 schemas at once.
- Show relevant schemas based on the current request and recent successful calls. Use `alwaysLoad` in `.clai/mcp.json` to prioritize tools and `prerequisites` to surface related tools without running them or changing permissions.
- Catch common argument mistakes before sending a call. A **Not sent** response explains which fields to correct.

### Context and tool reuse

- Restore the latest MCP catalog and up to eight recently used or loaded tool names after compaction. clai checks them against the current selection and schemas without storing argument values in the hint list or replaying calls.
- Preserve the previous request prefix and Anthropic cache breakpoints when summarizing a matching conversation that fits. Newly completed searches stay in the appended results so they don't invalidate the prefix. Cache hits still depend on the provider.

### Native search and optional Code Mode

- Use native tool search on supported OpenAI Responses (GPT-5.4+) and Anthropic Messages (Claude 4.5+) routes. `mcp.tools` and `mcp.call` remain available everywhere. Set `CLAI_MCP_NATIVE_SEARCH=0` to disable native search.
- Set `CLAI_MCP_CODE_MODE=1` in agent mode to chain up to eight read-only calls on one active server with `mcp.execute` and return only the selected data. The restricted interpreter keeps normal confirmation checks and disallows writes, cross-server calls and arbitrary JavaScript.

### Builds, testing and documentation

- Run macOS checks locally after a full `npm test` or `npm run test:deterministic`, or separately with `npm run test:macos`. GitHub Actions no longer waits for a Mac runner. Both Apple Silicon and Intel downloads remain available.
- Ignore macOS `.DS_Store` files when bundling skills so opening a skill folder in Finder no longer breaks the build. Pin Acorn to the locked version (`8.19.2`).
- Document setup and examples in `MCP.md`. Add `npm run bench:mcp` and publish tool selection, token use, cache and latency measurements in `docs/mcp-utilization.md`.

## v5.19.0 — 2026-12-24

### OpenCode Go provider

- Add OpenCode Go (`opencode-go`, aliases `opencodego`, `opencode go`, `ocgo`, `go`) as a catalog-driven provider: models, wire API (Chat Completions, Responses, Anthropic Messages, Gemini GenerateContent), endpoint, context and output limits, vision, tools, sampling support and reasoning efforts come from `GET https://opencode.ai/inference/go/v1/models` for the key's workspace. Set `OPENCODE_API_KEY` or `OPENCODE_GO_API_KEY`, or run `clai set opencode-go <key>` and `clai use opencode-go`.
- Keep conversations on one route with a stable `x-opencode-session` header per clai session (separate IDs for auxiliary and subagent sessions) and use `OPENCODE_GO_BASE_URL` or `clai set opencode-go --url` for proxies.
- Send `reasoning_effort` for Chat Completions models; `store: false`, encrypted reasoning replay, developer system messages and a session `prompt_cache_key` for Responses; adaptive thinking, `output_config.effort`, toggle or budget thinking and up to four cache breakpoints for Anthropic Messages; `thinkingConfig` with bearer auth for Gemini models.
- Keep catalog facts scoped to the key that fetched them, only follow advertised endpoints under the Go route, and honor catalog limits for disabled tools, tool choices, sampling fields, reasoning effort and thinking budgets.

### MCP servers and credentials

- Add encrypted per-server input storage and masked prompts in both Classic and OpenTUI, so API keys, bearer or named-header auth, stdio environment values and declared `inputs` can be entered, rotated or cleared without writing secrets into `.clai/mcp.json`.
- Extend `/mcp add` with guided, JSON and catalog installs; prompt for missing values on discovered servers; separate literal credentials and password defaults from pasted JSON into private inputs; keep OAuth and Burp flows unchanged.
- Add guided setup for built-in ZAP, Caido, Chrome and Firefox, and explain ZAP connection failures in prompts and toasts: missing key, Secure Only/HTTP mismatch, wrong port, refused connections, timeouts and untrusted certificates with `NODE_EXTRA_CA_CERTS` guidance.
- Document built-in, catalog and custom server setup, credential storage and ZAP troubleshooting in `MCP.md`, and keep `/mcp` help concise while listing the new setup and clear commands.

### Agent skills

- Add `bug-bounty-pipeline`, `submission-gate`, `access-provisioning` and `coverage-accounting` references to `clai-superman-skill`, and expand triage, duplicate-checking, evidence-reporting, sweep-methodology, bug-bounty, operations, recon-surface and web-api guidance. Rebuild bundled skill content.

### Tests and CI

- Add OpenCode Go catalog, wire, replay and request-snapshot coverage; normalize the `clai/<version>` User-Agent in snapshots so they stay stable across releases.
- Add MCP input, setup, ZAP error-guidance and native OpenTUI masked-entry tests, and keep native turn fixtures from fetching live free-model catalogs during tests.

## v5.18.2 — 2026-12-23

### OpenTUI

- Fix freezes when streaming, reopening or scrolling past an oversized reply. OpenTUI now shows a short preview instead of rendering thousands of lines at once, so Jump to latest remains responsive even in existing sessions.
- Click the preview to open the full reply in the pager. Transcript search still finds text in the middle of the reply, and saved history stays intact.

### Sessions and agent responses

- Queue prompts submitted during compaction instead of interrupting it. Avoid mistaking quoted examples or task descriptions for replayed conversations, and restore the transcript when plan compaction fails.
- Reduce repeated tool output and other redundant context in model requests. Finish turns with the final response instead of an extra `turn.end` call, and filter stray reasoning and tool markup from replies.

### Tests and CI

- Run the Node 22 and 24 test suites in four parallel shards each, batch cross-platform test runs, and cancel superseded runs on the same branch.
- Add native OpenTUI regression coverage for streaming, restoring, searching and navigating a session with a 31,000-line reply.

## v5.18.1 — 2026-12-23

### Agent skills

- Require a resource-first pass before working any surface: search `references/` for the surface's class and technology keywords and read every matching reference that applies (for example, all XSS-covering references for an XSS test), not just the obvious guide.
- Define high-value targets as any class generally considered critical/high or high-impact for the target's domain and program (SQLi, XSS, SSTI, RCE, SSRF, auth bypass and similar are examples, not a fixed list), and require trying very hard with every applicable attack type and multiple variations through WAF/403 blocks.
- Separate priority from effort: every class gets maximum effort; severity sets descending priority only (critical/high first, then medium, then low), with low-severity triage guidance.
- Treat confirmed findings as checkpoints: deepen impact, chain escalations, sweep siblings, then continue to the next untested surface.
- Record what the program expects and pays for (accepted classes, impact examples, severity/payout taxonomy, known issues, invalid classes) before testing; in-scope is not automatically payable.
- Handle capability limits without false negatives: try automated alternatives first (headless browser, DOM/source analysis, callbacks, screenshots, console/network capture, alternate oracles), ask for an exact human step only as a last resort, and record blocked/needs-human verification instead of a negative.
- Add research-when-stuck sources including practitioner threads, expand injection/browser/server-side/edge/WAF/operations/bug-bounty/evidence/recon references, and merge duplicate core-skill instructions without losing rules.
- Remove size-coupled skill test constraints and regenerate the embedded skill catalog and content.

## v5.18.0 — 2026-12-23

### Google Antigravity provider

- Add Google Antigravity (`antigravity`, aliases `agy`, `antigravity-cli`, `google-antigravity`) mirroring the Antigravity CLI (`agy` 1.6.2) OAuth flow, `v1internal` JSON wrapper, headers, labels, gzip compression (at 1,024 bytes or more), and SSE response envelope.
- Authenticate via `clai auth antigravity` (browser loopback on `http://localhost:<port>/auth/callback` with plain-text completion pages), `clai auth antigravity --headless` (code or callback URL paste), `clai auth antigravity --import`, or a direct access token via `clai set antigravity` / `ANTIGRAVITY_API_KEY`.
- Reuse existing `agy` logins on `--import` by checking the OS keyring first (macOS Keychain service `gemini`, account `antigravity-unified` and legacy `antigravity-oauth-token` / `antigravity` accounts, decoding `go-keyring-base64:` secrets) before falling back to `~/.gemini/antigravity-cli/antigravity-oauth-token` and `antigravity-oauth-token-unified`.
- Persist and forward `authMethod` across stored provider key slots, token refreshes, usage identity caching, and `pingProvider`. Refresh tokens automatically before expiry and on authentication rejection using the login OAuth client first (falling back to the legacy refresh client on `unauthorized_client`), with `agy`'s OAuth token and refresh scopes.
- Send `X-Aicode-Account-Track` on every Antigravity API request so `loadCodeAssist` resolves the account project (`aicode-consumers` for consumer accounts) and catalog; `ANTIGRAVITY_PROJECT` or `GOOGLE_CLOUD_PROJECT` overrides the project when set.
- Surface `loadCodeAssist` free-tier ineligibility (such as `VALIDATION_REQUIRED`) as a non-refreshable `AntigravityEligibilityError` (HTTP 403) showing `agy`'s `reasonMessage` and `Verify account:` link during sign-in, ping, model discovery, and requests instead of the generic no-project error.
- Load `/model` live from `fetchAvailableModels` (listing base model IDs from `agentModelSorts` with context/output limits and efforts) and map `/effort` (`low`, `medium`, `high`, `xhigh`, and `max` where supported) to variant IDs, `labels.model_enum`, and `thinkingConfig.thinkingLevel` (`LOW`, `MEDIUM`, `HIGH`, `100`, `200`). Fall back to `gemini-helium` and `gemini-4-hydrogen` (1,048,576 context, 262,144 output, `low`/`medium`/`high`/`xhigh` efforts) when discovery is unavailable.
- Support native Gemini function declarations and function responses with thought-signature replay, and classify Antigravity as `free-cloud` so `/freeonly` keeps it in the fallback chain.
- Add `/usage` reporting from `oauth2/v2/userinfo` (with the `loadCodeAssist` upgrade-link email as fallback), `paidTier`/`currentTier` plan info, `fetchUserInfo` region, project, Google One AI credit availability, and weekly and five-hour quota windows with reset times from `retrieveUserQuotaSummary`.
- Document Antigravity setup, authentication, models, and usage in `PROVIDERS.md` and provider info text.

### SubQ Savant and Free-1 Zen

- Add early-access `subq-savant-1.5` to `SUBQ_FALLBACK_MODELS` and generalize Savant discovery so newly listed `subq-savant-*` releases (excluding `-free` suffixes) inherit the documented defaults (4,000,000 context, 128,000 output, images, function tools, and mandatory reasoning with `low`/`high`/`max` efforts defaulting to `high`) while respecting explicit catalog limits and capabilities.
- Improve SubQ Responses stream integrity by reconciling delta and final `output_text`, `refusal`, `content_part.done`, and `output_item.done` events per output part without duplicating visible text, and preserve leading and trailing whitespace across interrupted stream continuations.
- Show model context and output limits immediately on provider switch, and keep the picker's active marker synced when auto-selecting the first live model during provider activation.
- Raise the OpenCode Zen (`free-1`) context policy for published 200,000-token models from 300,000 to 340,000 tokens in clai; explicit session overrides remain available via `/context`.

### Agent skills

- Add `references/duplicate-checking.md` to `clai-superman-skill` covering Bugcrowd's one-fix test, platform comparison axes, known-issue and regression rules, and workspace-first duplicate searches before submission.
- Refine `clai-superman-skill` core and reference guides (`bug-bounty`, `disclosure`, `evidence-reporting`, `operations`, `sweep-methodology`, `triage`, `web-browser`) plus `guides/security-skill.md`, and regenerate the embedded skill catalog and content.

### Tests and CI

- Add unit, wire, transport, auth, keyring, eligibility, usage, live-catalog, UI flow, and request-snapshot conformance coverage for Google Antigravity, plus SubQ Savant catalog and stream integrity tests.
- Normalize `os_type` and `arch` in Antigravity `User-Agent` request snapshot redaction so conformance snapshots pass across Linux x64 and macOS arm64 runners, and update snapshots for `x-aicode-account-track`.

## v5.17.0 — 2026-12-21

### Built-in MCP servers

- Ship Chrome, Firefox, Caido, and ZAP as built-in MCP servers. They appear as **available** in `/mcp` on new installations and after updating, with no project file or `/mcp add` step. Pick one in `/mcp`, or mention it in agent mode (for example `@mcp:firefox Show the open tabs`), and it starts on demand; nothing is installed or launched by listing, refreshing, or selecting all live servers.
- A server you configure yourself with the same name always takes precedence, even when disabled or invalid, and session servers do too. Set `CLAI_MCP_BUILTINS=off` to hide the defaults, or a comma-separated subset such as `CLAI_MCP_BUILTINS=chrome,zap` to keep only some. Restart clai after changing these variables.
- Chrome and Firefox run through their official MCP servers in isolated, headless profiles rather than your signed-in browser. Install Chrome (or Chromium on Linux) or Firefox 153+ locally, or point `CLAI_CHROME_PATH` / `CLAI_FIREFOX_PATH` at an executable. If Firefox reports that its process unexpectedly closed, update Firefox or set `CLAI_FIREFOX_PATH` to a current executable.

### Full Caido and ZAP tool sets

- Caido runs the pinned `caido-mcp-server` with its full default tool set — 86 tools across history, replay, WebSocket, race, scopes, findings, automate, intercept, tamper, workflows, environments, admin, and OOB — with no read-only mode or toolset restriction. Set `CAIDO_ACCESS_TOKEN` (or legacy `CAIDO_PAT`) to a local instance token, or use an existing Caido MCP login; `CAIDO_URL` overrides the default `http://127.0.0.1:8080`. Upstream credential redaction stays on, so sensitive header values are masked in results.
- ZAP connects to the MCP Integration add-on's full catalog: spider, AJAX spider, and active scan start/stop/status, contexts, history, report generation, passive scan status, and the `zap_list_resources` / `zap_read_resource` tools for `zap://` resources. Set `ZAP_MCP_KEY` to the raw security key from **Options → MCP Integration** (not a `Bearer` token); the default endpoint is `https://localhost:8282`, overridable with the loopback-only `ZAP_MCP_URL`. Trust your ZAP root CA before launching (for example via `NODE_EXTRA_CA_CERTS`); TLS verification stays enabled and redirects are refused.
- Tools that send traffic or change state follow clai's normal confirmation policy in agent mode. Ask mode remains limited to tools the server marks read-only, and configured secrets are redacted from catalogs, results, and errors.

### First-use provisioning

- On macOS, Windows, and Linux (x64 and ARM64), first use may download into the `tools/mcp` folder of your clai data directory: the browser servers from a pinned npm lockfile with lifecycle scripts disabled, plus SHA-256-verified geckodriver and Caido binaries from upstream releases. A compatible local Node.js with npm is used when present (`CLAI_MCP_NODE` selects one explicitly), with a checksum-verified private Node runtime as fallback. Browsers and the Caido/ZAP desktop apps themselves are not installed.

### Setup tooling command

- Add `/setup` to send a normal agent prompt that detects the OS and architecture, checks every security tool in the superman skill's tooling reference that applies to this machine, installs missing ones, updates outdated ones with the same package manager, verifies each installed tool runs, and finishes with a concise table of already present, installed, updated, skipped, and failed tools. Extra text after `/setup` is appended as additional instructions, and the prompt is queued when a turn is already running.
- Add the tooling-by-phase reference to the superman skill and document `/setup` in the README and command reference.

### Generation speed and turn completion

- Track reasoning and response streaming separately: each phase keeps its own token counter and elapsed time, so switching from thinking to answering no longer divides answer tokens by total turn time. Final answer metrics add completed response phases, include an `answer` sent through `turn.end` when it was not streamed, and reconcile with provider-reported token counts when available; billing is unchanged.
- The footer shows the raw generation rate, with `~` marking a rate estimated from streamed text, and no separate `think`/`thk` label, in both Classic and OpenTUI.
- Compaction token labels show `~` only for estimated counts: a provider-exact post-compaction measurement is displayed without the estimate mark, and measurement precision is preserved across session reloads.
- Place the `turn.end` boundary reminder in the request context and append a fresh copy when the nearest cue is more than 8,192 estimated tokens back, so long tool runs and greetings still finish in one turn instead of being split into another round. The appended reminder never rewrites earlier messages, and final-message recovery requests are left intact.

### Compaction

- Bound post-compaction history without rewriting reusable prefixes: fit visible continuation records beside the original tool-aligned prefix when replay alone exhausts the summary budget, summarize them chronologically with the conversation, and keep bounded redacted excerpts of unsummarized tool calls and results, including failures, when a partial summary is unavoidable.
- Preserve live requests, active tool groups, and the reusable wire prefix across repeated compactions; remove duplicate injected instructions, observations, and stale request blocks only from the replacement history. Covered for encrypted replay, oversized writes, repeated compactions, and serialized prefixes on Responses, Chat, Gemini, and Anthropic.

### Agent skills

- Add three reference modules to the `clai-superman-skill`: class-complete sweep methodology with a bug-class checklist, P0–P3 priority tiers and a bypass/research ladder for blocked classes; SPA and client-side recon with chunk-map harvesting, stub-mounted post-login shells and multi-sample parameter inference; and external-estate field lessons on ownership, CT/DNS census, scanner failures, determinism retests and verdict vocabulary. Add a tooling-by-phase reference with the phase/situation tool map, pacing, wordlists, raw-wire and race tooling, missing-tool handling, and the canonical `/setup` tool inventory.
- Strengthen the skill core and domain guides with falsification-first differentials, constant-gate sweep stops, dimension-scoped negatives, measured impact with a proof-basis label, discovery-completeness artifacts before any exhaustion claim, confirmed-primitive completion chains and stored traffic reuse, plus refreshed guidance for offline artifact extraction, MCP endpoint authorization, EDR telemetry surfaces, vendor-fix patch recovery, mobile instrumentation and red-team work. Regenerate the embedded skill catalog and content.

### Tests and CI

- Add coverage for default discovery, config precedence, provisioning integrity and cache recovery, full Caido/ZAP catalog passthrough, and picker/agent behavior, plus a built-output smoke script that now runs in CI on every platform.
- Add regression coverage for compaction footprint and prefix continuity, phase-separated generation progress, the refreshed turn boundary reminder in native and text protocols, the footer generation rate in both terminals, and `/setup`; sync the tool catalog guard and isolate source-update builds.

## v5.16.1 — 2026-12-20

### Updating clai

- Run `clai update` as your normal user. On Linux and macOS, `sudo` can now prompt in the terminal when replacing a protected executable or updating a protected global package. The rest of clai runs without elevated privileges.
- On Windows, check write access before staging, explain when UAC approval is needed, and verify the update worker before it runs with administrator privileges. Declining approval cancels the update.
- Older versions still use their existing updater for this upgrade. If it cannot replace your installation, use the original installation method to install v5.16.1.

### Compaction and session recovery

- Allow more room for summaries of large sessions without making ordinary summaries longer. Preserve the original request prefix for prompt caching and keep the original context if the provider truncates the summary.
- After compaction, reload the Superman skill and read only general guidance and references for the current or next phase. Continue unblocked work rather than stopping at a partial progress report.

## v5.16.0 — 2026-12-19

### Parallel tool execution

- Run independent foreground tools concurrently with a rolling pool of up to eight slots. A slot is reused as soon as any call finishes instead of waiting for a fixed batch, while writes, approvals, and unsafe or uncertain calls remain exclusive ordering barriers.
- Size the pool from available CPU and memory, scaling concurrency down under pressure and falling back to serial execution when resource probes are unavailable or invalid. Calls are serialized rather than rejected.
- Bound lookahead to four times the active capacity so large bursts retain only a small window of pending receipts, then record results, skips, and failures in original request order without duplicates or dropped calls.
- Resolve prerequisites without holding an execution slot, keep dependency waits from consuming process capacity, and reconcile tool-call IDs in linear time for large batches.
- Admit explicit `after` scheduling only for safe foreground work: known read-only inspections and version probes, plain git inspections, read-only curl requests, and inline probes without file or network I/O. Interactive, elevated, background, redirecting, and mutating commands serialize automatically.
- Clarify shared scheduling guidance in the system prompt and describe the optional `shell.exec` `after` field so independent foreground commands run together while conflicting work stays ordered.

### Terminal interfaces

- Animate the red, green, and yellow tool ball only while a call is actually running. Queued and waiting cards show a static grey ball, including siblings of running calls, and finished tools keep their final color.
- Share one 600 ms timer across running tool cards in OpenTUI, skip timers for queued, idle, reduced-motion, or uncolored cards, and reuse cached Classic blocks for queued cards that are not animating.
- Close unfinished queued and running tool cards when a turn ends, aborts, or errors, distinguishing a call that had started from one that never ran.
- Align Classic and OpenTUI context editing, including `Ctrl+L` and an ASCII `^L` fallback, replace the font-dependent context marker with a standard single-width `✎`, and keep the status line and context-limit chip layout consistent across terminal widths.
- Keep single bold spans inline in thinking and separate only consecutive highlights.
- Allow one to four suggested answers in `user.ask` alongside the built-in typing option.

### Free-1 and session behavior

- Start new sessions at the highest supported non-Ultra effort and restore each session's saved effort exactly, including off and explicit Ultra.
- Raise only OpenCode Free-1's special 250k default for published 200k context windows to 300k, and add a stable clai instructions and tool-schema handoff for Free-1 without changing other routes.
- Document the Free-1 context policy in `PROVIDERS.md`.

### Agent skills

- Add the Superman hunter's mandate and three non-negotiables: recon before testing, program scope and rules as law, and blockers recorded and parked instead of stopping the hunt. A newly discovered surface reopens recon for its asset before testing.
- Require a phase-wise `plan.md` for big or significant targets once recon saturates, assigning every recorded surface to a severity-ordered phase before the first test.
- Tighten report submission rules so every script, report, and evidence file uses relative paths inside `submission/`, and remind compacted sessions to load `clai-superman-skill` for security engagements.

### Tests and reliability

- Extend cross-platform CI coverage for context controls, thinking layout, session effort, Free-1 routing, and terminal status navigation, and make the queued-indicator footer check work on Windows.
- Stabilize independent tool-start ordering in the skill delivery test and isolate startup update toast tests from `CLAI_NO_UPDATE_CHECK`, `CLAI_OFFLINE`, and the persisted last-check timestamp.
- Add deterministic coverage for resource limits, large bursts, abort and recorder failures, dependency outcomes, slot refills, and both terminals' tool indicators.

## v5.15.1 — 2026-12-18

### Agent skills

- Stop skipping tool calls while a skill core or reference is still unread. Skill loading is guidance, not a scheduler barrier: a shell command or file read emitted beside `skill.load` or a reference read now runs normally. Explicit `after` dependencies, permission checks, scope rules, and cancellation are unchanged.
- Rebuild the Superman core around an engagement lifecycle: read the starting kit (`operations`, `recon-surface`, plus `bug-bounty` or `triage` when applicable) before recon; recon runs to saturation before testing; every surface is recorded under `surfaces/` as it is found; testing proceeds guide-first per surface or category; severity descends from critical/high to lower only after the higher frontier is exhausted; closure gates end the work.
- Add a compaction resume protocol to the skill: reload the core when it is no longer in live context, rebuild the current stage from the ledger, `surfaces/`, `findings/`, and plan state rather than memory, then read the references that apply to that stage and surface.
- Add one static continuation rule for post-compaction skill recovery to the agent system prompt, and update the compaction recovery message to point at on-disk stage records.

## v5.15.0 — 2026-12-15

### Web and HTTP fetches

- Stream and decode response bodies so `web.fetch` and `http.fetch` return complete readable pages or raw HTTP evidence by default, without the old fixed capture limits.
- Return a searchable file reference when a response is too large to fit inline. In private sessions, keep responses off disk and clearly label preview-only output.
- Request headers or body only, select the first or last lines, or set separate limits for captured bytes and displayed output. Parallel fetches share the available context budget without rewriting cached request prefixes.

### Agent skills

- Remove the 12,000-character cutoff for skill instructions, including inline selections, subagents, and batches that mix skill documents with regular files. Never record clipped or missing instructions as loaded.
- Load a selected skill’s core before its references. Preserve complete active instructions through context compaction and request a reload when anything is missing or incomplete.
- Expand the bundled Superman skill with focused web, API, infrastructure, triage, repair, and disclosure references. Route to the guide that matches the task instead of loading the whole reference library.

### Agent handoffs

- Send `turn.end` together with the final reply in the same response, and keep an explicit pause paused instead of continuing to work.
- Recover a missing declaration with one bounded, neutral confirmation instead of inferring intent from prose, and stop honestly after repeated failures.
- Keep truncated or malformed tool markup and its arguments out of streamed output and saved transcripts, then run only an unambiguous replacement call.

### Parallel tool calls

- Run eligible independent calls from one response in parallel. `after: []` marks a call independent, while `after: [1, 2]` releases it only after those earlier calls succeed.
- Skip dependents when a prerequisite fails without cancelling unrelated calls, and keep results in request order across bounded groups.
- Preserve original call numbers when a malformed or duplicate call is dropped, so dependencies never bind to the wrong call.
- Keep unsafe commands, writes, approvals, and provider single-call limits as ordering barriers.

### Plans

- Insert a new task at a one-based `position` directly in `task.add` or `plan.update`, shifting later tasks down instead of requiring a separate `task.move`.
- Accept `position` for a whole batch or for individual entries in input order, reject mixing the two, and roll back the entire edit when one entry is invalid.
- Let explicit positions take precedence over automatic parent grouping and unfinished-report deferral; omitting `position` keeps the previous behavior.
- Preserve saved order, IDs, dependencies, states, evidence, and Responder links, and show the task pane in the same order.

### Reliability

- Replace fixed prompt-size assertions with behavioral, cache-prefix, and runtime-context checks so prompt tests no longer fail on incidental token counts.
- Stabilize the history contention and native OpenTUI pager tests by holding the history lock through the prompt check and waiting for both output streams to appear in the same frame.

## v5.14.0 — 2026-12-13

### Security skills

- Rebuild `clai-superman-skill` around a compact core: non-negotiables, evidence envelopes, an easy-to-hard escalation ladder, and five closure gates before any completion claim. Keep the core inside the prompt-cache budget and load domain guides only when the target calls for them.
- Add recon and surface expansion, edge and WAF bypass, network and infrastructure, red-team operations, and reverse engineering and malware analysis as first-class domains.
- Refresh every existing domain guide with current techniques and sources, and give each one a "when blocked" research shelf with a next step instead of a dead end.
- Read the matching domain reference as soon as evidence reveals a surface, and reload the core plus the needed guides after compaction. The bundled catalog instruction now covers bug bounty work and requires that per-surface loading.

### Agent answers and transcript

- Keep SubQ SQML tool markup and its arguments out of assistant transcripts and reasoning rows, including when a tag arrives split across streamed chunks or the stream is cut off.
- Show a `<turn.end answer="…"/>` answer once, honor its reason, and ask for a final message when the tag carries neither prose nor an answer.
- Preserve literal markup inside tool arguments so JSON string data is not mistaken for protocol markup.
- Drop empty reasoning rows while retaining private reasoning token counts.

### ChatGPT subscription

- Show the active account email and the remaining resets in `/usage`; a missing count reads `not reported`, and viewing usage never spends a reset.
- Align Fast mode with current Codex clients: a `-fast` selection uses the base model with priority processing, eligibility follows the catalog's service tiers, and a routing hint travels with the request.
- Read model metadata, reasoning levels, and Fast eligibility from the live catalog, including `gpt-6.3-astra`, and keep Codex balance data out of the on-disk balance cache.
- Renew a credential that the model catalog rejects instead of falling back to a stale catalog or the default model, and refuse a token refresh that returns a different account.

### Interface

- Update the agent card as soon as the session mode, provider, model, or thinking effort changes.
- Finish partial markup and drop empty thinking blocks when a transcript stream is interrupted, so protocol tags never reach the transcript.
- Regenerate the README's OpenTUI preview to match the current styling.

## v5.13.0 — 2026-12-12

### Agent sessions and caching

- Finish a turn with its answer and completion status in the same response. Keep unfinished work visible instead of treating a promise as completion.
- Let users type an answer for a choice that needs more detail. Keep masked answers out of the transcript.
- Keep Agent-mode task lists lightweight and cumulative as follow-ups expand the work; reserve detailed proposals and approval for Plan mode.
- Reuse retained file reads and unchanged MCP catalogs across turns. Append new context without rewriting the provider's cached request prefix.

### MCP and REA

- Connect Classic and OpenTUI directly to Burp Suite DAST for read-only review of existing findings. Run `/mcp add burp-dast` and use `DAST_API_KEY` or a masked session-only key. No bridge is needed.
- Reuse catalog signatures and resolve exact MCP tool names without scanning unrelated schemas.
- Keep live REA 7.1 tool contracts visible, serialize connection changes, and stream installer downloads to disk while checking integrity.

### Terminal and interface

- Use the normal text color for `fs.read` filenames, including linked segments, clipped paths, nested batch previews, and wrapped pager headers. Keep metadata accents and failure indicators distinct.
- Handle Escape followed by `/` reliably when closing a picker or pager. Keep picker row striping on items without tinting headers or hints.
- Use live terminal dimensions to keep the composer and status visible on the last usable rows. Match terminal padding to the canvas where supported and restore the terminal background when detaching or exiting.
- Add `maxBytes` to `terminal.read`. Preserve complete characters and terminal control sequences across output pages, and show exit codes or signals when available.
- Avoid competing recovery files while another process is writing history, and retry transient file-delete races on Windows.

### Install and update

- Ship smaller standalone binaries and checksum-verified gzip downloads. Keep the raw binaries available for existing installers.
- Verify Windows downloads on PowerShell installations that do not provide `Get-FileHash`.

## v5.12.3 — 2026-12-11

### Steering and sessions

- Steer active turns without interrupting in-flight work. Tab switches between steering and the queue, and a steer stays visible until it reaches the transcript.
- Keep `/effort`, including `ultra`, local to the current session without changing other instances or the configured default.

### Agent handoffs

- Accept valid completed subagent reports with trailing status punctuation, while retaining report validation. Settled reports no longer reappear or resend on the next prompt.
- Make focused lookups, useful failure evidence, and safe batching defaults for the agent and subagents without dropping verification.

### Terminal UI

- Narrow OpenTUI’s Tasks pane slightly and give the old spacer to the transcript. Restore rounded aqua tool outlines without changing status colors.
- Keep user prompts and tool inputs in the normal text color. Simplify `fs.read` previews and color read metadata aqua in the OpenTUI pager.
- Keep compaction summaries visible under concise headers. Match Classic’s response-to-summary spacing to OpenTUI and give pager text a blank row below the top controls when there is room.

## v5.12.2 — 2026-12-10

### Subagents

- Pause research at ten minutes or after 150 actual tool calls, whichever comes first. Cached reads do not count. The parent sees elapsed time, the dispatch count, and up to two recent calls, then decides whether to stop or continue with a focused prompt.
- Skip equivalent searches and reuse known matches across compaction without hiding new matches or blocking searches in a different scope.
- Keep the child’s prompt-cache key and retained evidence when continuing on the same route. Unfinished calls are not replayed automatically.
- Preserve same-size edits during implementation worktree integration, even when Git timestamps have not changed.

### Sessions

- Don’t fetch a model catalog in a fresh unbound session until a provider is selected or the first turn uses the default provider.

## v5.12.1 — 2026-12-10

### Subagents

- Skip equivalent searches and reuse known matches across compaction. A new search scope or a new matching line remains eligible for investigation.
- Replace fixed request and tool-call limits with a six-minute research checkpoint. The parent sees elapsed time, the dispatch count, and up to two recent calls, then decides whether to stop or continue with a focused prompt.
- Preserve the child’s checkpoint and prompt-cache key when continuing in the same process. Recover retained findings and redacted recent tool activity after a process restart.
- Preserve same-size edits in implementation subagent worktrees, even when Git timestamps have not changed.

## v5.12.0 — 2026-12-06

### Grok (xAI)

- Add the Grok provider on xAI's Responses API (`https://api.x.ai/v1`), with `XAI_API_KEY`, `XAI_BASE_URL`, `clai set grok`, the `xai` alias, and key rotation on authentication, model-access, quota and rate-limit errors.
- Default to `grok-4.7` and discover language models and aliases from the live catalog, including context limits and advertised efforts; `/model refresh` bypasses the two-minute metadata cache.
- Take modalities and effort levels from xAI's language catalog and fall back to published model information when the catalog omits limits or efforts; `/effort` offers `off` only when the model accepts `none`.
- Stream through the Responses API with inline image input and native function calling, send `store: false`, and replay encrypted reasoning and tool calls in their original order.
- Keep the shared prompt prefix stable and send a hashed session `prompt_cache_key` for cache routing; `/usage` reports cached-input and reasoning tokens when xAI returns them.
- Document Grok in `PROVIDERS.md` and the README provider table.

### Engagement scope

- Bind scope edits to the current session: `/scope` changes survive resume and do not affect other sessions or the default policy for unbound sessions.
- Add `/scope status`, `/scope edit`, `/scope set`, `/scope add`, `/scope new`, `/scope clear` and `/scope inherit`, plus `clai scope add --session <id>` and `clai scope show --session <id>` for one-shot updates.
- Edit **In scope** and **Excluded** together in either terminal UI; exclusions win, and the same rule cannot be saved in both lists.
- Support `=host` exact matches, `*.domain` descendant wildcards, plain domains, IPv4/IPv6 addresses and CIDRs; an HTTP URL in a target list contributes its host only.
- Keep the scope in the request context across compaction without replaying stale request metadata, and treat an unreadable policy as invalid until it is repaired or cleared.
- Check managed `http.fetch` method, destination, DNS addresses, redirects and retries against the scope before each request; public `web.fetch` and `web.search` result fetches honor **Excluded** without treating **In scope** as an allowlist.
- Keep loopback development reads working with remote-only scope unless explicitly excluded, and reject DNS or redirect escapes.
- Document the scope model, one-shot commands and its limits in the README and usage guide.

### Memory and rendering

- Large pasted messages use fewer terminal text buffers when expanded. The full text remains available for viewing, searching and copying.
- Long sessions use less memory during screenshot replay. Delayed callbacks no longer keep completed model requests alive. Image retention limits and provider cache inputs are unchanged.
- Tables in streaming terminal responses keep their bottom border when the next paragraph starts. Following text is separated by at least one blank line, even when the source has none.

### Tests

- Cover Grok catalog discovery, Responses streaming, replay and request snapshots; session scope isolation, compaction preservation, DNS and redirect enforcement, and the scope modal.
- Update Codex replay fixtures for route-aware helpers.

## v5.11.0 — 2026-12-05

### SubQ

- Add the SubQ provider on its native Responses API (`https://api.subq.ai/v1/responses`), with `SUBQ_API_KEY`, `SUBQ_BASE_URL`, `clai set subq`, and key rotation on authentication, quota and rate-limit errors.
- Default to `subq-savant-1.4` with the documented 4,000,000-token context and 128,000-token output limits when the catalog lists IDs only; live catalog entries override them.
- Keep Savant reasoning always on with `low`, `high` and `max`; `/effort` offers only the efforts the route accepts and never adds `ultra`.
- Continue a matching turn with `previous_response_id` and send only new input; rebuild the request from local history when the parent response or an uploaded file is gone.
- Keep leading instructions stable and send later system context as conversation messages, so the prompt prefix survives context updates.
- Upload images and documents through the Files API once per credential, wait for processing, and re-upload a file the service no longer has.
- Send function tools natively, express forced choice and single-call limits in instructions, and treat a usage-capped response as `length` without tool calls.
- Map SubQ error codes (`insufficient_credits`, `model_not_allowed`, `response_not_found`, `file_not_found`, `validation_error`, `unsupported_value`) to their HTTP statuses.
- Skip effort preflight and rejection recovery for SubQ.

### Free

- Route `free-1/subq-savant-1.4-free` through OpenCode's native Responses endpoint, bypassing the Chat Completions translator that rejected hosted web search.
- Fall back to portable tool history once when the gateway rejects translated tool output, without changing the saved transcript or disabling native tools for the next response.
- Register `turn.end` on Savant Free so a text-only reply without a declaration gets one completion check instead of stopping at a promise.
- Keep the existing portable history policy for Savant models still on Chat Completions and native history for unaffected Free 1 routes.

### Reasoning

- Render provider-private reasoning notices as a `Private reasoning` block with the token count the provider reported, instead of estimating from the notice text.
- Place deferred reasoning before the output it preceded and persist its token count across transcript hydration.

### Responses transport

- Finish a stream on its terminal proof when configured, capture the response ID, and drop tool calls from a usage-capped response.
- Treat `instructions` as the instruction section in request fingerprints and register the SubQ serializer.

### Interface

- Refactor `/model` discovery so an empty live SubQ catalog stays live, the stored model is preserved, and SubQ rows show context and output limits.
- Refactor `/effort` option building; an unsupported SubQ effort now names the accepted values.

### Docs and tests

- Document SubQ and the Free 1 Savant Responses route in `PROVIDERS.md` and the README provider table.
- Cover SubQ catalog, continuation, files and streaming; Free Savant Responses and portable tool history; `turn.end` on Savant Free; private reasoning rendering; and the new request snapshots.

## v5.10.2 — 2026-12-03

### Fixes

- Keep keyboard focus in the composer when the footer location viewport is clicked, and take it back on the next key after the transcript or another region grabbed it.
- Dismiss the slash-command menu with Esc while keeping the typed draft, and reopen it when editing resumes.

### Tests

- Cover footer-click focus retention, focus recovery, Esc dismissal and menu reopening in the native slash-command suite.

## v5.10.1 — 2026-11-30

### REA

- Preflight tool arguments against each tool's closed schema before dispatch, so missing, unknown or mistyped keys fail locally with the accepted signature instead of a provider round-trip.
- Keep optional argument names in the tool index and preserve signatures for native-query and `open_binary` tools when the catalog exceeds the index budget.
- Mark engine-dependent tools with `@ids` routes and report per-engine operation coverage from `binary_session`.
- Turn `capability_unavailable`, `unsupported_provider`, `target_unavailable` and undeclared-operation errors into recovery hints naming the rejecting provider, its supported architectures and the next call to make.
- Render the provider's error message in failure summaries instead of the raw JSON prefix.

### Memory

- Budget the managed REA Node heap and Ghidra headless heap from available RAM, with `CLAI_REA_NODE_HEAP_MIB` and the existing Ghidra variables as overrides.
- Run managed REA calls sequentially instead of up to eight concurrent analyses.
- Decode JSON-RPC frames with incremental block accumulation, making large replies linear in frame size: a 10 MiB frame dropped from 252 MiB to 56 MiB peak and from 2.9 s to 10 ms.
- Ghidra analysis of the same workload dropped from 1,145 MiB to 885 MiB with identical evidence.

### Docs and tests

- Document the REA tool index, `@ids` routes, local rejection and memory overrides in `REA.md`.
- Add regression coverage for argument preflight, memory budgets and JSON-RPC framing.

## v5.10.0 — 2026-11-30

### Subagents

- Add write-capable (implement) subagents with scoped workspaces, model identity, strategy selection and integration tracking.
- Track subagent context limits across Classic and OpenTUI, and surface hidden queue items with a dedicated strip/row and jump-to-latest.
- Compact subagent tool cards to child id, title, mode, status and report headline instead of the raw evidence banner and JSON.
- Improve the cancellation ladder and subagent cancel handling.

### Interface

- Pin the current turn's prompt to the top of the transcript while it is scrolled out of view, with click-to-jump back in both interfaces; fade it after a short scroll idle and pause the countdown on hover.
- Replace the `YOU` badge with the classic `›` prompt mark in sticky and user prompts, and confirm empty-queue toggles with a toast.
- Refine the composer gutter, placeholder, effort label and status density, and show location and branch whenever the terminal is wide enough.
- Drop diff +/- markers in favour of tinted rows and tone-coloured gutters, expand tabs to four columns, separate hunks with ⋯, and move the single-file pager header into its border title.
- Paint the OpenTUI background with the theme colour, simplify the compaction block and plain prompt row, and read ctrl+X everywhere including toasts.

### Docs and tests

- Refresh the OpenTUI README preview asset and its generator.
- Expand coverage for subagent context limits, queue visibility and prompt layout, and stabilize the pending-tools cycle test timeout.

## v5.8.1 — 2026-11-28

### Memory

- Stop unbounded RAM growth in long sessions: release binaries bundled React's development build, whose reconciler wrote a `performance.measure` entry into the unbounded global performance timeline on every render, so long sessions grew to several GB.
- Preload the production React builds for `dist` and npm runs before the UI starts, restoring the previous `NODE_ENV` afterwards.
- Replace `structuredClone` of request and history snapshots with `clonePlain`, which copies structure but shares strings instead of duplicating them.
- Keep only digests and lengths in the session frame encoder instead of whole serialized messages, and reuse serialized tool transcript items while their persisted output is unchanged.
- Persisted history and request payloads are byte-for-byte unchanged.

### Builds

- Build release binaries with `bun --production`, so the JSX transform and the React runtime are both production. A bare `NODE_ENV` define left `jsxDEV` calls in the bundle.

### Tests

- Cover `clonePlain` deep-copy semantics, byte-identical serialization, own `__proto__` keys, and shared non-plain values.
- Prove compiled entry points load the production React builds while TypeScript sources keep the development builds their JSX transform expects.
- Cover tool transcript reuse while persisted output is unchanged.

## v5.8.0 — 2026-11-27

### Decision questions

- Add the `user.ask` tool: the agent asks up to three decision questions per call, each with two to four options plus a typed answer. Both UIs share one picker with number keys or arrows to choose, space to toggle multi-select, a free-text row, back and next across questions, and esc to skip.
- Allow two question calls per turn in plan mode and one in other modes; skipping spends the turn's remaining budget. Sessions without an interactive user get a clear unavailable result.

### Plans and tasks

- Plan tasks carry concrete steps naming the files, symbols or assets to change and the check that proves them. `plan.create`, `plan.update` and `task.add` accept them, notes on `plan.create` tasks are persisted instead of dropped, and ACTIVE PLAN lists the steps of open tasks.
- Reject a thin plan-mode draft once per turn with the exact gaps — a vague detail, or tasks without steps or acceptance criteria — and accept the next attempt as written.
- Extend the plan-mode directive with a frame/investigate/design/review/submit sequence, task sizing and step rules, an example task, and CONVENTIONS TO FOLLOW and USER DECISIONS sections.
- Allow read-only shell in plan mode, including `2>/dev/null`, file-descriptor duplication and scratch paths, while blocking real file writes and `tee` targets. Blocked calls now explain that read-only commands still work.

### Token efficiency

- Append short ACTIVE PLAN UPDATE deltas on task transitions instead of full plan copies, cutting plan text by about 84% over a 10-task run. Structural changes, compaction and more than 12 accumulated updates still fall back to a full snapshot.
- Drop plan fields from SESSION STATE while the plan block is live, so it changes only when live facts do.
- Send subagent tool schemas and delegation policy only while orchestration is on, saving about 2.4k estimated tokens per request on the default route.
- Stop copying the turn's images onto recovery nudges, and skip the `shell.jobs` orientation step when no jobs exist.
- Render a prompt-independent skills catalog when every skill fits, so repeated turns produce byte-identical text and history dedupe drops it.

### Terminal and UI fixes

- Paint the theme foreground and background with OSC 10/11 while Classic owns the screen and restore them on leave and in every reset path, so a tinted terminal profile no longer recolors the UI.
- Color the intro card with exact theme colors so Classic and OpenTUI match.
- Wrap long question options under their number instead of truncating them.
- Flush the child channel before exit so the Classic exit summary reaches the host.
- Queue job log reads instead of sharing a stale in-flight read.

### Tests

- Prove agent-mode requests and compaction reuse the cached prefix.
- Prove the full plan and task list survive compaction in both modes.

## v5.7.4 — 2026-11-25

### Live job pagers

- Stream stdout and stderr in Classic and OpenTUI while jobs run, including progress written without a newline.
- Show the status-colored command once in OpenTUI without changing the saved job logs.

### Providers

- Improve Codex model routing and compatibility with the Responses API.

## v5.7.3 — 2026-11-25

### Output pagers

- Scroll long tool and subagent output continuously in OpenTUI and Classic while keeping the rendered view bounded.
- Copy complete disk-backed output, or report the clipboard size limit instead of silently copying only the tail.

### Plans and tasks

- Add related follow-up tasks in one call. Update an existing plan's title and scope without losing completed work or reopening approval.

## v5.7.2 — 2026-11-24

### OpenTUI fixes

- Scope mouse selection in response tables to the entry where the drag starts, so selecting wrapped cell text no longer picks up borders, neighboring columns, or other rows.
- Copy a wrapped entry as continuous text without the table's padding or line breaks, and start the selection from the blank space inside a cell.

## v5.7.1 — 2026-11-23

### OpenTUI fixes

- Keep the command and file completion menus full width and clickable above the Tasks pane, without shortening it.
- Start with Tasks collapsed in small terminals. Open it automatically at 120 columns by 20 rows when a plan exists, while respecting manual Show and Hide choices across resizes.

## v5.7.0 — 2026-11-23

### Task pane and command menu

- Float the slash-command menu above the composer as a full-width overlay, so opening `/` no longer shortens the task pane and the menu spans the whole terminal instead of the transcript column.
- Label responder rows as `↳ Responder: <title>` and other nested rows as `↳ <title>` in both the OpenTUI and Classic task panes.

### Tasks and jobs

- Apply grouped task status updates in one atomic `task.update` call with `updates: [{ state, taskIds, note? }]`, rejecting partial batches.
- Require concise titles for model-launched background and Responder jobs, and show those titles without redundant Responder badges.
- Keep responder titles in the task pane and merge job registries written by other processes, so a second clai process can no longer drop jobs or notifications.
- Use the same tool labels in OpenTUI and Classic (`Explored`, `Shell`, `Edited server.ts`).

### Sessions

- Opening a session from history no longer rewrites its record, so it stops jumping to the top of history; only new content — a prompt, compaction, a generated title or a model change — updates recency.
- `clai -c` resumes the most recent session for the current directory and starts a fresh session when that directory has none, instead of opening a session from another directory.
- Pin a session's origin directory, so resuming it from elsewhere no longer relocates it.

## v5.6.0 — 2026-11-22

### Kiro

- Adopt the kiro-cli 3.5.0 wire protocol: send the exact `KiroCLI/3.5.0 KAS/0.66.119` client identity and use `POST /v1/responses` (CreateResponse) as the primary API, falling back to `generateAssistantResponse` when the operation is unavailable.
- Stream text, reasoning, tool calls, refusals, context usage and credits from CreateResponse SSE events as they arrive, including parallel tool calls and multi-turn tool results.
- Keep images, prompt caching, conversation identity and usage accounting working on both APIs. The system prompt rides in the first user turn because `instructions` is account-gated.
- Restore reasoning blocks for thinking models: carry the thinking directive into CreateResponse turns and split `<thinking>` tags that arrive across stream deltas.
- Keep login, token refresh, 401 retry and credential persistence unchanged.

### Pagers

- Show `^U`/`^D` for jump-to-top and jump-to-bottom instead of `home/end`, and accept both chords in the classic pager and paged artifact sources.

### Fixes

- Accept usable compaction summaries and copy completed selections.
- Deflake the classic transcript-find escape test by waiting for the pager state instead of a fixed delay.

## v5.5.0 — 2026-11-19

### Providers

- Add Sarvam Token Factory with Chat Completions V2, an optional Responses API, and model discovery for context windows, images, tools, and reasoning settings.

### REA

- Select a Node.js version that satisfies REA's package requirements. Bootstrap a verified private runtime when needed and keep the active REA session available if an update fails.
- Start the managed REA lazily through `mcp.enable` with `clai-rea`. Improve provider-selection guidance, report progress during long analysis calls, and forward cancellation to REA.
- Keep plan mode read-only when an aggregate `mcp.enable` would select the managed REA server, while still allowing unrelated servers.

### MCP

- Redact credentials that a server refreshes mid-call from progress text, not only the ones present when the call started.

### Terminal and context

- Render Markdown tables with optional edge pipes in streamed and completed responses. Wrap long cells, preserve escaped pipes and Unicode characters, and stack fields when a table cannot fit the terminal.
- Keep inline-code spacing intact when a colour change splits a wrapped line, and keep whitespace-only table cells inside the table borders.
- Recognise a table that starts immediately after a `<p>` tag.
- Preserve literal markup in code examples and render HTML line breaks in lists and quotes.
- Estimate post-compaction context from the retained messages and current request overhead. The next provider usage report replaces the estimate in the context counter.

## v5.4.0 — 2026-11-16

### Transcript search and slash commands

- Ctrl+R opens transcript search from any focus on every OS, including non-Latin layouts that report the base key. Matches highlight in place in the chat transcript, the active match is revealed and centred, and up/down, Ctrl+R and n/N step through matches with wraparound. Pagers share the same incremental search and highlight only the matched text; Escape clears a search before closing the pager.
- Slash commands open their menu and dispatch when the draft starts with invisible format characters or an IME full-width slash, while ordinary paths such as `/tmp` stay prompts.

### Code block copying

- Wrapped code rows start with a ↪ mark and break before space runs so a selection maps back to the exact source. Mouse selections in both interfaces drop code block frames and wrap marks and rejoin wrapped lines, including selections that start or end inside a block. Response code blocks get a copy tab that copies the whole block and shows a toast.

### Turn completion

- Declare `turn.end` in the same response as the final message, removing the extra TURN END CHECK request and its second thinking block on every finished turn. All guidance lives in the static prompt, tool schema or appended messages, so request prefixes stay cache-stable across turns, compaction and goals.
- Limit `turn.end` to Meta's Muse models, the only routes that stopped mid-task. Other routes no longer carry the tool or pay the extra check request.
- Keep a later response's reasoning below earlier answers instead of hoisting it above the first assistant row of the turn.

### Loop guard

- Track a change epoch so fix-and-rerun iteration always runs. The epoch advances when a non-read-only action produces a result it has not produced before, or when any action observes a different result; a cycle counts as unchanged only while the epoch holds. Duplicate call replay now also requires no state change since the round it ran in.

### Goals

- Persist goal turns, tokens, elapsed time and last verdict in `goal.json`, so reopening clai restores the counters instead of rebuilding them from zero.

### Providers

- Sign Gemini 3+ tool calls with a `thought_signature`, and derive thinking support and efforts from one versioned spec so Gemini 4 and later resolve efforts per model.

### Turn summary

- Show the tokens used by each prompt on the turn summary, measured from the session usage ledger between turn start and end.

## v5.3.0 — 2026-11-12

### Tool status balls

- Draw the tool status ball as a one-cell `●` in both the Classic and OpenTUI transcripts. The previous sphere was a Kitty inline image, and iTerm drops those placements whenever the screen is cleared, so the ball collapsed into a stray placeholder dot after a repaint or resize. A text glyph renders identically in every terminal and survives every redraw.
- Cycle red → green → yellow every 600 ms while a tool is queued or running, then hold a static green (done) or red (failed, blocked) ball. Pending and running tools share the same animation, and terminals without Unicode fall back to `*` and `x`.
- Sit the ball directly against the tool name with one cell and one space, instead of the two-column image placeholder that shifted the name right.

### Task pane

- Drop the completed `✓` from the OpenTUI task pane and start completed titles in the freed column, including wrapped lines, so every line of a finished task shares one left edge. Other states keep their glyphs.

## v5.2.1 — 2026-11-11

### Turn completion while Responder works

- Skip the turn-end check when a reply ends while a Responder job is still running and will wake the agent on completion. Delegating long work and yielding no longer triggers a "you stopped" nudge; unread Responder results are still raised first, and the check resumes once no Responder job can wake the agent.

### Responder task titles

- Title Responder subtasks in the task pane with the same label as the Responder block above the composer: the job name when one is given, otherwise the redacted command display. Delegation records no longer show the raw command input and are retitled from the launched job.

### Image viewing

- Let `image.view` open up to six images per call, matching the retained image limit and clamped to the model's image budget. Retention still settles to half the limit, so image releases stay batched and prompt caching is preserved.

## v5.2.0 — 2026-11-08

### Refuseless, Unrestricted, Unaligned, Respan and Silk Compute providers

- Add the `refuseless`, `unrestricted`, `unaligned`, `respan` and `silkcompute` providers (`REFUSELESS_API_KEY`, `UNRESTRICTED_API_KEY`, `UNALIGNED_API_KEY`, `RESPAN_API_KEY`, `SILK_API_KEY`), each with endpoint overrides, up to 10 rotating credentials, streaming, native tools and live reasoning.
- Read each provider's live model catalog: context windows, maximum output, image input and reasoning support follow the selected model. Refuseless and Silk Compute also publish the reasoning levels each model accepts, so `/effort` offers exactly those, `off` is sent as `none`, and models without a `none` level always reason. A catalog that drops a level stops offering it on the next refresh. Where a catalog does not publish levels, the standard effort ladder applies.
- Unaligned reads its public native catalog while sending OpenAI-format requests; Respan keeps token-priced chat models from its gateway catalog, marks Claude requests with content-block cache controls, and sends a session `prompt_cache_key` that the gateway forwards to OpenAI and drops for other providers.
- Treat the catalog image flag as authoritative for Refuseless, Unrestricted and Unaligned, so a model-name heuristic can no longer override a catalog that says a model is text-only.

### Context window default

- Raise the fallback context window for models with no published or table limit from 200,000 to 250,000 tokens. Automatic compaction for these models now starts at 175,000 tokens instead of 140,000, and the context chip shows `250k`.

### Mode badge colors

- Color the mode badge on the intro card with the same background as the mode badge below the composer in Classic and OpenTUI (agent teal, ask indigo, plan amber). The intro card previously used a different color for each mode.

### Explicit turn completion

- Add the `turn.end` tool. The agent calls it with its final message and a reason (`completed`, `answered`, `needs_user_input`, `blocked` or `stop_requested`), judged only against your latest message, and the turn ends without another request. Tool-free answers, questions back to you, genuine blockers and explicit stop instructions are all valid ends. The declaration resets for every new prompt and counts only when the rest of the response is successful plan or job bookkeeping and no Responder result is unread.
- When a reply ends without a tool call and without `turn.end`, ask the model once whether it is finished. It either declares the end, which keeps its earlier reply as the answer, or makes the next tool call. Some models, such as Muse Spark, end a round with a progress line like "Moving to the cross-pass diff." and the turn stopped with work unfinished. The check is a fixed message appended after the reply, so earlier cached context is reused, and further checks need more tool work first, so turns cannot loop.

### Image retention

- Release the oldest image payloads once the conversation carries more than the model's image retention limit (at most six images, within its byte budget), settling to half the limit so rewrites stay batched and near the tail of the cached prefix. Your latest prompt and the newest images keep their pixels; released ones become a note listing their paths, and the model can call `image.view` to look again. This runs before each agent round and each ask research round.
- Restore saved history newest-first under the same limits, so a resumed session keeps the image set the live loop retained instead of spending the budget on the oldest message first.

### History picker

- Keep the selected session in view in OpenTUI's history and option pickers when the list's layout arrives after the picker opens or the terminal is resized. The picker listened for a viewport event OpenTUI never emits, so the current session could open scrolled out of sight on a slow first frame or after shrinking the window.

### Upgrade notes

- No session migration is required. Sessions saved by v5.1.x resume unchanged, and images released from history are re-read from disk only if the model asks for them again.
- Turns now end on the explicit `turn.end` declaration; a reply that stops without one is checked once before the turn closes.
- Models with no published context limit now default to 250,000 tokens, so automatic compaction starts at 175,000 instead of 140,000.

## v5.1.6 — 2026-11-01

### Image tool cards

- Show `image.view` and `image.ocr` calls as one row per image with its path (`image 1/2: shots/before.png`) in OpenTUI, matching `fs.read` cards, instead of dumping the raw `{"paths": […]}` arguments. Paths that exceed the card width are middle-clipped with the filename intact, OCR options stay on their own line when the input carries them, and the pager header lists every image the call opened so the full input remains recoverable.

### Smooth transcript scrolling

- Glide wheel input on each renderer's own frame clock in Classic and OpenTUI. Motion now follows elapsed time instead of when input reports arrive, so bursty SSH input scrolls as continuous 60 fps motion instead of uneven multi-row jumps. Distance stays exact, single notches move exactly one row, reversals respond on the next frame, the glide stops at the transcript edges, and keyboard or jump navigation still cancels pending wheel input.
- Keep OpenTUI's frame rate at its 60 fps cap when an animation-frame request starts live rendering while a frame is already scheduled. OpenTUI 0.4.5 started a second frame loop in that case, roughly doubling frames, CPU and terminal output during scrolling.
- Keep the OpenTUI transcript moving while an older or newer window of items mounts, instead of holding the scroll position until the swap completes and then jumping.

## v5.1.5 — 2026-11-01

### Goals

- Add `/goal <condition>`, which starts a turn with the condition and keeps working until an evaluator judges it met or impossible. Verdicts appear in the transcript, and a strip above the composer in Classic and OpenTUI shows the elapsed time and evaluated turns.
- Add `/goal` status (condition, running time, evaluated turns, token spend and last reason), `/goal pause`, `/goal resume`, and `/goal clear` with the aliases `stop`, `off`, `reset`, `none` and `cancel`.
- Pause the goal after an interrupt, three turns without tool calls, 50 automatic turns, or a rate limit. Retry network and server errors three times. Clear it after authentication, credit, model-availability or context-overflow errors. Defer evaluation while subagents or background jobs run, with check-ins after 30 minutes.
- Restore active and paused goals when a session resumes. Store them per session, redacted, and skip storage in private mode and with `--no-history`.
- Keep the prompt cache warm: the evaluator repeats the last request with identical tools and reasoning settings and appends the question, which is never saved to history. Continuations are appended as hidden messages. `Esc` cancels an in-flight evaluation.

### Context usage after compaction

- Report the size of the compacted request right after `/compact` and automatic compaction. Previously the context indicator kept the provider count of the discarded history, so it could show several times the real size until the next request corrected it.

### Smooth scrolling over SSH

- Apply pending wheel input on the next paint instead of spreading a burst over trailing animation frames. OpenTUI coalesces reports across separate input chunks until its renderer is ready, avoiding repeated scroll/layout work between visible frames.
- Keep Classic's interactive paint interval at its 60 Hz target instead of adding cost-based delays during wheel input. Adaptive background pacing remains unchanged.
- Compact redundant terminal style sequences in durable attachments while preserving text, cursor commands, queries, UTF-8 and opaque control payloads, including tmux passthrough. A real-renderer fixture reduced OpenTUI's ANSI stream by 62% compared with that same stream before compaction; Classic's already-minimal stream was unchanged. Total traffic still depends on content and paint cadence, and network latency or VM load can still affect responsiveness.
- Retain the complete transcript, exact wheel displacement, navigation and jump-to-latest cancellation. Discard orphaned wheel input when a transcript unmounts without losing pending input during synchronous window replacement.

### Compaction and file-read diagnostics

- Quote the actual latest one to three user prompts in compaction memory, including a lone unfinished prompt, instead of substituting a retained-message placeholder. Keep existing excerpt limits, credential redaction, live-message retention and cache/replay prefixes intact.
- Derive multi-file `fs.read` failure summaries only from failed entries. Successful source containing words such as `failure`, `ENOENT` or `clearTimeout` no longer supplies a misleading error snippet; real partial failures still retain every successful read and per-file status.

## v5.1.4 — 2026-10-26

### Settings and output retention

- Add `/settings` in Classic and OpenTUI with filtering, arrow/Tab navigation, keyboard toggles, and persistent preferences.
- Turn automatic tool-output saving off by default. Enable it through settings when needed; explicit captures, background logs, and interactive-session logs remain available. Do not display saved-output paths when no file was created, and preserve private-mode restrictions.
- Render image/paste attachment labels, brackets, and caret boundaries in aqua, including whitespace-prefixed, wrapped, and Unicode input.

### Cleaner OpenTUI controls

- Connect tool commands and their output with a continuous branch, including multiline arguments and failed or blocked details.
- Remove tool-card and task-pane expand-all/collapse-all buttons while retaining individual disclosure and keyboard controls.
- Show **Hide** inside the task pane and **Tasks** below the composer only while the pane is hidden. Preserve an explicit hidden preference across plan updates.
- Remove delivered results from the Responder strip, including delivered-but-unread entries. Keep running and awaiting-delivery work visible without changing result consumption or Jobs history.
- Stabilize history selection and scrolling, simplify pagers, and keep image-view cards compact.

### Meta model capabilities

- Prefer published model context limits, output limits, and reasoning efforts. When Meta returns only model IDs, use the documented 1,048,576-token context for Muse Wonder 1.0 and Muse Spark text models rather than the generic 200k fallback.
- Show only supported effort levels. Preserve literal `max` for Muse Wonder 1.0 and standard Muse Spark 1.3 in complete and streaming requests, including after catalog refreshes and earlier learned downgrades. Keep credential-scoped cached metadata separate and omit unsupported reasoning controls.

### Composer-only token speed

- Show token speed only below the composer in Classic and OpenTUI. Retain duration, completion status, line-change counts, and `/changes` in turn summaries without appending TPS.
- Settle the footer to the completed turn's aggregate output tokens and provider-active duration, including aborted and failed turns. Preserve live estimates, stored generation metrics, and lifecycle fencing against late events.

### Reliability

- Restore River usage reporting and strengthen provider-accounting coverage.
- Keep oversized MCP discovery output bounded in model context even when automatic saving is disabled, without advertising a nonexistent artifact.
- Accept generated history session IDs whose timestamp ends in `sk`, without weakening rejection of secret-like parent identifiers. Add a deterministic regression for the intermittent subagent-history CI failure.
- Extend native terminal and cross-platform CI coverage for settings, output retention, attachment colors, and tool/task interactions. Correct the stale multi-file pager-title assertion.

### Upgrade notes

- No session migration is required. Automatic tool-output saving is now opt-in; existing saved files are not removed.
- Task-pane, tool-card, and Responder-strip control changes are OpenTUI-only.

## v5.1.3 — 2026-10-25

### Status-aware command colors

- Color tool-pager commands green on success, yellow while queued or running, and red on failure or blocked execution in Classic and OpenTUI.
- Apply the same status colors to command titles in job-tail views, including live completion, failure, and paused readers. Preserve output colors, wrapped multiline commands, search highlighting, and file syntax highlighting.

### Live TPS corrections

- Refresh live TPS during provider pauses instead of leaving a fast burst frozen on screen. Stop sampling when the request settles, is cancelled, or retries.
- Apply cumulative OpenAI-compatible and Gemini usage after the output in the same frame so subsequent estimates do not count that output twice. Exact counters immediately replace displayed estimates without disabling update throttling.
- Include reasoning and tool-call output when throughput is the only stream observer. Completed TPS remains reported output, including reasoning, divided by provider-active time; live `~` readings are estimates, not visible-answer speed.

## v5.1.2 — 2026-10-24

### Responsive attachments

- Show submitted prompts immediately while images are prepared asynchronously, including queued prompts sent with **Send now**. Keep typing, navigation, clipboard operations, and `image.view` responsive during image loading and conversion.
- Reference original image files instead of making redundant scratch copies. Cache successful image preparation with source-change invalidation, while preserving model image limits, cancellation, and the exact bytes sent to the provider.
- Display compact attachment labels such as `[Image 1]` instead of full file URIs in the composer and transcript, without losing the underlying file reference or changing ordinary prompt text.

### Compact, live, persistent TPS

- Use the shorter `tps` label below the composer in Classic and OpenTUI. Remove the visual `ctx` and Shift+Tab hints while preserving context-limit editing and keyboard mode switching.
- Update throughput during generation with event-driven, throttled updates. A `~` prefix identifies estimates while streaming; exact provider output-token counters replace estimates when available. Reasoning and tool-call output are included without counting reasoning twice in provider usage.
- Retain the latest reading through tool execution, idle periods, and the next turn. Clear it when the provider, model, or session changes, and reject late updates from cancelled or settled work.
- Keep live estimates separate from completed-turn summaries. Saved summaries continue to use exact reported output and provider-active duration, excluding tool execution and auxiliary requests.

### Reliable long-running REA analysis

- Increase managed Ghidra and Hopper startup defaults to **two hours**, and the Swift helper startup default to **ten minutes**, so large imports are not cancelled by the earlier short startup deadline.
- Prevent a global MCP timeout from imposing a shorter deadline on managed REA calls. Preserve explicit request deadlines, manual cancellation, and bounded connection/availability checks. See [REA.md](https://github.com/pentoshi007/clai/blob/v5.1.2/REA.md) for configuration.

### CI reliability

- Fix the native attachment-flow test on CI's pinned Bun 1.3.14 by awaiting actual request dispatch and turn completion instead of treating renderer idleness as completion of asynchronous file preparation. Preserve responsive-typing, compact-label, normal-send, queued-send, and exact image-byte assertions.
- Add live-streaming, cancellation, lifecycle-fencing, throughput-math, and Classic/OpenTUI footer regressions across terminal widths.
- Await background history recovery and full Ctrl+C cancellation settlement before fixture cleanup. Restore persisted model selections explicitly in compaction tests so changing default-provider catalog limits cannot change their expected context window.
- Pin elapsed-time fixtures away from rounding boundaries. Wait for the actual session-prompts pager and completed disk search instead of matching transcript or search-input text, and reject late disposed-source errors in the native test.

### Upgrade notes

- No configuration or session migration is required. A `~` TPS value is a live estimate, not an exact provider measurement; providers that report usage only at completion receive their exact rate at that point.

[Full comparison since v5.1.1](https://github.com/pentoshi007/clai/compare/v5.1.1...v5.1.2)

## v5.1.1 — 2026-10-23

### Long-running MCP and REA tools

- Remove automatic MCP tool execution and stall deadlines, including the outer watchdog that cancelled REA analysis after about 63 seconds. Stdio, HTTP, and SSE calls wait for completion unless manually cancelled or given an explicit request deadline.
- Keep connection startup, authentication, catalog discovery, and shutdown safeguards. Explicit request deadlines cover reconnect and retry without replaying ambiguous writes.

### Foreground-only Esc and immediate mouse cancellation

- Keep double keyboard `Esc` limited to the main agent in Classic and OpenTUI. Shell jobs, Responder tasks, subagents, and their result delivery continue; background-only activity does not arm Esc cancellation.
- Make the OpenTUI `esc: cancel` button stop the main agent on one click, without keyboard confirmation or hover expansion.
- Preserve bulk cancellation through `Ctrl+C`, explicit manual stops, and exiting clai, including bounded shutdown cleanup of owned jobs.
- Add long-running transport/watchdog regressions and native OpenTUI checks covering hover layout, one-click abort, double Esc, real background process survival, Responder result delivery, and Ctrl+C cleanup.

[Full comparison since v5.1.0](https://github.com/pentoshi007/clai/compare/v5.1.0...v5.1.1)

## v5.1.0 — 2026-10-23

This release adds the Hinoki provider and a bundled, on-demand security skill, improves skill recovery after compaction, and fixes tool progress and terminal rendering. It covers all changes since **v5.0.0**.

### Hinoki provider

- Add `hinoki` with the default `hinoki-offensive` model, authenticated model discovery, streaming answers and reasoning, function calls, and image support. Configure it with `clai set hinoki` and `clai use hinoki`, or `HINOKI_API_KEY`; `HINOKI_BASE_URL` and saved endpoints can override the default URL.
- Use published model metadata for context/output limits, tools, vision, and reasoning controls. Retain learned limits between sessions, coalesce concurrent catalog requests, and isolate caches by credential and endpoint. Temporary catalog failures retain the last successful result with a retry cooldown; authentication errors remain visible for key rotation.
- Preserve complete conversation and tool-result replay, per-session cache affinity, shared key failover, and measured cached-input, cache-write, and reasoning-token usage when the API reports it. Cache hits and workspace credit balances are not inferred.

### Bundled skills and compaction recovery

- Ship `clai-superman-skill`, an on-demand security investigation library covering web/API, identity, cloud, mobile, native systems, wireless/OT, AI agents, supply chains, and related research workflows. Include its usage guide and evaluation scenarios in the npm package.
- Discover bundled skill metadata without eagerly loading reference content. Embed the library in standalone binaries and materialize its files only when loaded. Project, user, and custom-root skills with the same name continue to override the bundle.
- Preserve a bounded index of loaded skills and previously read references through both summarized and mechanical compaction. Tell the agent to reload still-relevant instructions when their full content has left live context, rather than treating a historical load marker as sufficient.
- Allow necessary skill reloads after compaction without authorizing replay of side-effecting tool sequences. Keep stable prompt/tool prefixes and cache affinity intact when loading or recovering guidance.

### Tool progress and file reads

- Show a pending tool card as soon as the provider identifies a streamed call, before its arguments finish. Animate argument preparation in both interfaces, stop the thinking timer at the tool boundary, and update the same card when complete arguments arrive and execution begins.
- Reconcile parallel calls by wire ID or stream order, deduplicate legacy progress signals, and settle incomplete previews on cancellation, errors, or retry. Partial argument bytes are not displayed, and an unfinished preview is never recorded as a successful tool execution.
- Use one `fs.read` input parser across execution, tool schemas, argument display, outcome handling, and read-only subagents. Normalize unambiguous single-file and multi-file inputs while rejecting conflicting paths, ranges, and ambiguous filter placement with actionable errors.

### Terminal rendering and responsiveness

- Make wheel scrolling in Classic and OpenTUI follow current input instead of replaying a long frame-by-frame backlog. Preserve single-notch precision, catch up after delayed frames, and cancel remaining motion on reversal, boundaries, and explicit jumps.
- Keep clipped artifact paths and other one-row text stable while the transcript scrolls. Middle-clip long whole-text links to preserve both ends without losing their target.
- Pin the OpenTUI status line to the terminal bottom across viewport resizes, and restore the trailing gap after turn summaries.
- Restore a dedicated version row on startup cards in both interfaces, including the compact `ver` label at narrow widths.
- Keep bold reasoning titles on their own rows in both interfaces without changing ordinary assistant emphasis or losing streamed markdown consistency.
- Color Responder-owned plan rows by task state, matching their glyphs and phase chips. Adjust split and overlay pane widths to retain a clean gutter.

### Validation and packaging

- Check generated bundled-skill content for drift during CI and normal builds, and include it in native compilation.
- Expand regressions for Hinoki routing/catalogs/streaming, skill discovery and packaging, cache continuity through compaction, pending tool lifecycles, file-read parsing, real terminal geometry, scrolling, and plan rendering.
- Repair catalog, updater, snapshot, and loaded-machine timing regressions so the release remains gated on the complete cross-platform CI suite.

### Upgrade notes

- No configuration or session migration is required for this release. Existing providers and user/project skills remain supported.
- Hinoki requires its own API key; generation is charged against the provider's workspace credits. See [PROVIDERS.md](https://github.com/pentoshi007/clai/blob/v5.1.0/PROVIDERS.md#hinoki) for setup and capability details.
- The bundled security skill loads on demand and does not grant extra tool permissions or change engagement scope. Override it through a normal project/user/custom skill, not by editing its generated cache. See the [security skill guide](https://github.com/pentoshi007/clai/blob/v5.1.0/guides/security-skill.md).

[Full comparison since v5.0.0](https://github.com/pentoshi007/clai/compare/v5.0.0...v5.1.0)

## v5.0.0 — 2026-10-22

This release covers all changes since **v4.19.0**, including the REA integration, session and interface improvements, provider fixes, and the reliability work below.

### Accurate completion statistics

- Show output tokens per second alongside elapsed time, file changes, and `/changes` in Classic and OpenTUI, including narrow layouts and restored transcripts.
- Calculate TPS from reported output tokens and model-active generation time across foreground calls. Tool execution, user waits, auxiliary calls, and compaction do not inflate the rate; reasoning tokens are not counted twice.
- Preserve earlier valid measurements when a later generation is interrupted. Aborted turns retain measured TPS, and exact partial usage is included when the provider reports it. Missing usage is never replaced with guessed token counts.

### Live output and durable queued prompts

- Keep tool-output and job pagers live in both interfaces, following streamed output, spool replacement, final artifacts, externally appended job logs, and log rotation.
- Preserve paused scrolling when output completes, with explicit follow controls, bounded reads, redacted output, and cleanup of subscriptions and file watchers.
- Stream the OpenTUI compaction pager through progress, replacement, final summaries, and failures instead of opening a frozen snapshot.
- Persist unsent queued prompts per session with validated, redacted, atomic storage. Recover them after crashes, normal shutdown, session switches, and composer editing.
- Remove a queued prompt only after foreground model submission is acknowledged. Pre-submission failures retain and pause the prompt rather than silently losing it or retrying indefinitely. Private/no-history sessions do not persist the queue.

### On-demand reverse engineering with REA

- Add managed REA installation, updates, connection controls, and status, with `@rea`, `/rea <task>`, and an in-app `/rea guide` in both interfaces.
- Attach a version-matched, grouped tool index and workflow only when needed, preserving the stable system prompt and native tool catalog. Indicate tools that need an open target, an analysis engine, or unavailable prerequisites.
- Add explicit user-run `/rea engines` status, install, use, and remove workflows for Ghidra, Java, and configured external engines. The agent cannot install analysis engines on its own.
- Harden downloads with trusted HTTPS hosts, redirect validation, published SHA-256 checks, streamed size limits, stall detection, and disk-space checks. Reject unsafe archive entries and corrupted extraction.
- Improve macOS, Linux x64/ARM64, and Windows installation behavior, including native decompiler builds where required, Windows path and rename handling, stale staging cleanup, selected-engine environment precedence, and clear unsupported-platform guidance.
- Improve cancellation, reconnect sequencing, staged-update version reporting, installation contention messages, strict argument hints, exact tool lookup, and lazy archive loading.

### Sessions, compaction, and terminal interfaces

- Store sessions in individual append-only delta logs, automatically importing legacy `history.jsonl` while preserving the original file. Keep rejected frames separately and avoid unnecessary history reloads.
- Rebuild compaction memory around the active goal, scoped instructions, gathered context, completed work, next steps, relevant files, genuine issues, and the latest user prompts. Preserve inherited instruction scope and stable replay prefixes.
- Reduce per-frame transcript work and smooth wheel scrolling in both interfaces. Fix OpenTUI wheel stalls, duplicate acceleration, window-update races, and final-tool-card reachability without discarding saved history.
- Refresh startup cards with clearer mode and permission badges, responsive labels, a consolidated version/welcome row, and correct provider/model pairing in Classic.
- Improve whole-cell mouse selection, padding-origin drags, selectable startup and plan content, and plain-click behavior. Remove the transcript scrollbar.
- Render markdown in completed and streaming reasoning, including emphasis and fenced code, with incremental caches. Improve status spacing, context chips, and tool durations.
- Print large piped `history --show` output completely under Bun and regenerate the README preview from the real OpenTUI renderer.

### Providers and agent reliability

- Cache model lists for two minutes instead of up to thirty; never cache empty or fallback lists. Add `/model refresh` and `/models refresh [filter]`, bypass stale/in-flight results, and identify unavailable live catalogs accurately.
- Size reasoning output budgets from learned, live, remembered, or documented model limits, up to 131,072 tokens where supported. Preserve context fit and learn actual output caps from provider rejections with a bounded retry.
- Send a stable per-session River `prompt_cache_key`, preserve DeepSeek reasoning on tool-bearing requests, and derive Free/Zen context limits from the live catalog.
- Recover from malformed DSML tool calls rather than terminating the turn.
- Allow `http.fetch` to reach private, loopback, CGNAT, and metadata addresses while retaining engagement-scope enforcement.
- Recover from asynchronous shell artifact open, write, and flush failures without crashing Bun or discarding bounded output. Surface actionable storage warnings and fatal-shutdown diagnostics.
- Clean recognized session scratch folders after ten days of inactivity, checking at most daily across processes. Protect active sessions, recently modified files, and symlink targets; leave saved conversations and global/custom artifact retention unchanged. Compare expiry conservatively at millisecond precision so filesystem timestamp rounding cannot delete a folder at the exact ten-day boundary.

### Safer tools and agent guidance

- Allow `fs.edit` replacements of `""` to delete exact matching text. Keep empty search text invalid with actionable guidance rather than a generic argument error.
- Clarify exact current `oldText`, whitespace and line endings, safe creation/insertion alternatives, stale-preview risks, and the requirement to re-read after a no-match result.
- Require Responder delegation for finite work expected to exceed four to five minutes, including long suites, builds, scans, and CI watches. Keep interactive sessions in terminal tools and persistent servers/watchers in named normal background jobs.
- Preserve useful prompt safeguards and raise the native prompt-overhead guard to 23,000 estimated tokens.
- Keep deliverables out of scratch directories and avoid adopting unrelated same-named projects. Scope persistent instructions to the actual project while preserving cross-turn prompt-cache prefixes.
- Prevent MCP fuzzy matching from overriding built-in tool names or wire spellings, preserving built-in confirmation and parallel-safety rules.

### Validation and distribution

- Expand regressions for provider cancellation and exact TPS, both terminal interfaces, live pagers, queue submission/restart/shutdown behavior, atomic storage, tool edits, prompt variants, cache stability, and platform-specific REA behavior.
- Isolate test home directories and disable the real keychain during tests so placeholder provider keys cannot overwrite developer credentials.
- Harden CI checkout credentials and require SHA-256 evidence in the REA smoke test.
- Synchronize the v5 version across runtime metadata, npm lockfile, Homebrew and Scoop templates, and include this changelog in the npm package.

### Upgrade notes

- Existing configuration remains supported; legacy session history is imported automatically and retained.
- Queued-prompt persistence does not promise distributed exactly-once delivery across a crash between remote acceptance and local acknowledgement.
- TPS is omitted when exact provider usage is unavailable rather than displaying a fabricated rate.
- REA engine setup remains an explicit user action; platform prerequisites and limitations are documented in [REA.md](REA.md).

[Full comparison since v4.19.0](https://github.com/pentoshi007/clai/compare/v4.19.0...v5.0.0)
