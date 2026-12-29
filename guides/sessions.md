# Persistent sessions

[← Back to README](../README.md)

## Detach and resume

Run `/minimise` (aliases: `/minimize`, `/minmize`) inside clai to return to your shell while the agent keeps working. The printed message includes the session ID and resume command.

| Command | Behavior |
| --- | --- |
| `clai --resume` | Reattach to the most recent live or saved session across directories (switches to its working directory if it exists) |
| `clai --resume <id>` | Reattach to a specific session (unique ID prefix works) |
| `clai -c` / `clai --continue` | Prefer the latest session for the current directory |
| `clai history` / `/history` | List saved and live sessions (running / attached / detached) |
| `clai history --show <id>` | Print a saved session as JSON |

Resume flags apply to interactive launches only; one-shot prompts always run separately.

## SSH and multiple terminals

Start clai on a remote host, detach with `/minimise`, and reconnect later over SSH with `clai --resume`.

To share a live session across multiple terminals (for example, desktop + phone over SSH):

- Run `clai --resume <id>` in each terminal.
- All attachments see the same live conversation and can submit prompts or shortcuts.
- Each terminal keeps its own dimensions, draft, scroll position, selection, and UI mode (`--tui` or `--classic`).
- Closing or minimising one attachment leaves the agent and other attachments running.

Durable detach requires an interactive terminal, a compatible PTY transport, and history enabled (`--no-history` and private mode run in the foreground only).

## Elevated launches (`sudo clai`)

On Linux and macOS, `sudo clai` shares your invoking user's config, history, and sessions — a normal `clai --resume` can reattach to a session minimised from `sudo clai` and vice versa. Explicit `CLAI_*_DIR` overrides still apply.

## History, diffs, and compaction

- `/new` starts a fresh session while keeping the previous one saved (and running if detached or attached elsewhere).
- `/save <name>` names the current session.
- `/prompts` browses sent prompts with timestamps, provider, model, and effort (`Up`/`Down` recalls them in the composer).
- `/changes` shows total and per-file line additions/removals for the current session.
- `/compact` compacts older turns into structured memory (goal, instructions, gathered context, work done, files, open issues, and last 3 prompts verbatim) without deleting the saved transcript. Session rules carry across compaction and resume; task rules apply only to the active task.
- `/context` shows current context usage; `/output` opens retained tool output.
- `/clear` **deletes** the current session everywhere; `/reset` **deletes** all saved history. Use `/new` when you want to keep the previous conversation.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `--resume` doesn't attach after SSH drop | Confirm you logged into the same host as the same OS user, then check `clai history`. |
| Can't detach with `/minimise` | Check private mode (`clai privacy status`) and ensure you didn't pass `--no-history`. |
| Old session missing after `sudo clai` | Earlier root-owned history is not imported automatically; inspect `~/.clai/sessions/` or run `clai history`. |
| Transcript looks huge / slow | Run `/compact` to shrink active context (saved transcript remains searchable). |
