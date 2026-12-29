# Terminal interface and shortcuts

[← Back to README](../README.md)

clai ships two interfaces:

- **OpenTUI (default on macOS & Linux):** Requires Bun (bundled in native binaries) and at least `60×14` cells.
- **Classic (React/Ink):** Always used on Windows, smaller terminals, or when forced via `clai --classic` (`CLAI_CLASSIC=1`).

Pass `clai --tui` to request OpenTUI explicitly (falls back to Classic if unavailable).

## Recommended terminals

| Local OS | Recommended | Alternatives |
| --- | --- | --- |
| Linux | [Kitty](https://sw.kovidgoyal.net/kitty/binary/) | [WezTerm](https://wezterm.org/installation.html), [Alacritty](https://alacritty.org/) |
| macOS | [iTerm2](https://iterm2.com/) | [Kitty](https://sw.kovidgoyal.net/kitty/binary/), [WezTerm](https://wezterm.org/installation.html), [Alacritty](https://alacritty.org/), Terminal.app |
| Windows | [Windows Terminal](https://learn.microsoft.com/windows/terminal/) | [WezTerm](https://wezterm.org/installation.html), [Alacritty](https://alacritty.org/) |

The interface follows the OS where clai runs (WSL and SSH sessions on Linux use OpenTUI), while keys, mouse, and clipboard come from your local terminal and any multiplexer in between.

## Composer, pastes, and transcript

- **Slash commands & mentions:** Type `/` for suggestions (`↑`/`↓`, `Tab`, `Enter`); paths like `/tmp/notes.txt` remain plain prompts. Type `@` for file mentions, `@mcp:<server>`, or `@rea`.
- **Large pastes:** Fold into a compact placeholder (e.g. `[1200 chars pasted #1 · Ctrl+E]`). Press `Ctrl+E` or `Alt+E` near it to expand just that block (in OpenTUI, hover to preview or double-click to expand).
- **Code block copying:** Click the **copy** tab on a code block header. Drag-selecting across wrapped code rows (`↪`) automatically rejoins wrapped lines.
- **Settings (`/settings`):** `↑`/`↓` or `Tab`/`Shift+Tab` to move, `←`/`→` or `Enter`/`Space` to toggle, type to filter, `Esc` to close. Changes save immediately.
- **Tool cards:** Previews show the first 3 lines. Press `Ctrl+O` (or click `+ click to expand`) to expand; `Ctrl+T` toggles finished reasoning blocks. Large outputs open in the built-in pager.
- **Queue vs steer:** While the agent runs, press `Tab` (with suggestion menu closed) to switch between steering the current turn and queueing for the next turn. In Classic, `Ctrl+Z` (Control on macOS; alias `Alt+Q`) hides/shows queued message blocks without deleting them.
- **Background a running command:** Press `Ctrl+B` on the latest eligible foreground shell card to keep the process running in the background while the agent continues (in tmux with default prefix, press `Ctrl+B` twice). Eligible commands also move to Responder automatically at their foreground deadline unless `background:"never"` was set. Find the job in `/jobs` or ask the agent to stop it.
- **Cancel vs quit:** Double-press `Esc` (or click `esc: cancel` in OpenTUI) to stop only the agent you are viewing while background jobs and other agents keep running. `Ctrl+C` aborts active work; press again to quit.
- **Task pane (OpenTUI):** Click `+`/`−` or **Expand all**/**Collapse all**. When focused: `↑`/`↓` select, `Enter` toggle, `→`/`←` expand/collapse, `E`/`C` expand/collapse all, `PageUp`/`PageDown` scroll, `Ctrl+P` full plan view.

## Keyboard shortcuts

Run `/shortcuts` inside clai for the full context-by-context list.

| Action | Shortcut |
| --- | --- |
| Send prompt | `Enter` |
| Insert newline | `Shift+Enter`, `Alt+Enter`, or `Ctrl+N` |
| Switch steering vs queueing (while running) | `Tab` |
| Expand folded paste nearest cursor | `Ctrl+E` or `Alt+E` |
| Delete whole line (composer) | `Ctrl+U` (empty draft: jump to top) |
| Delete word backward | `Ctrl+W` (or `Option/Alt+Backspace`) |
| Cycle mode (`ask` → `agent` → `plan`) | `Shift+Tab` |
| Switch identity (`developer` ↔ `hacker`) | `Ctrl+I` (Kitty/CSI-u) or `/identity` |
| Stop the agent in the current tab (everything else continues) | `Esc` twice |
| Next / previous agent tab | `Ctrl+PageDown` / `Ctrl+PageUp` |
| Abort work / quit (press twice) | `Ctrl+C` |
| Background latest foreground shell command | `Ctrl+B` |
| Open background jobs | `Ctrl+J` |
| Toggle plan / tasks pane | `Ctrl+H` |
| Open full plan details | `Ctrl+P` |
| Toggle tool output / reasoning | `Ctrl+O` / `Ctrl+T` |
| Hide/show queued messages (Classic) | `Ctrl+Z` (or `Alt+Q`) |
| Search transcript or open pager | `Ctrl+R` |
| Jump to latest output | `Ctrl+D` |
| View full shortened message/menu item | `F2` |
| Repaint screen | `F5` or `/redraw` |

## Searching the transcript and pagers

Press `Ctrl+R` from the composer, transcript, task pane, or any pager. Search is case-insensitive, literal (special chars aren't regex), and spaces match any whitespace or newline run.

- `↑` / `Ctrl+R`: previous match · `↓`: next match (wraps around).
- `Enter`: close input and keep highlights; with transcript focused, `n` / `N` step forward/back.
- `Esc`: clear search (in a pager, second `Esc` closes the pager).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| OpenTUI fails to launch | Run `clai doctor` to verify Bun, confirm terminal size ≥ `60×14`, or use `clai --classic`. |
| Screen scrambled after resize / `Cmd+K` | Press `F5` or run `/redraw`. |
| `Shift+Enter` submits instead of newline | Use `Ctrl+N` or `Alt+Enter`. |
| `Option+Backspace` doesn't delete word (macOS Terminal.app) | Enable **Use Option as Meta key** in Settings → Profiles → Keyboard, or use `Ctrl+W`. |
| `Ctrl+I` doesn't switch identity | Terminal doesn't send Kitty/CSI-u keys — use `/identity`, `/developer`, or `/hacker`. |
| `Ctrl+B` intercepted by tmux | Press `Ctrl+B` twice. |
| Mouse clicks/scrolling don't work | Check terminal mouse reporting or SSH/tmux mouse settings (`set -g mouse on`). |
