# Updating clai

[← Back to README](../README.md)

Run `/update` inside clai or `clai update` in your terminal. clai detects and updates the exact installation that launched it (never a different copy on `PATH`). Your config, history, and credentials are preserved.

| Installation | What `clai update` does |
| --- | --- |
| Official native binary / install script | Downloads for your OS/arch, verifies SHA-256 and version, replaces the binary (rolls back on failure) |
| Homebrew | Refreshes formulas, upgrades clai in the owning prefix, verifies the binary |
| npm / Bun / pnpm / Yarn Classic | Updates the owning global or local package and verifies the launcher |
| Scoop (Windows) | Refreshes manifests, updates the owning user/global install, verifies |
| Source checkout | Builds a clean, upstream-tracking checkout in an isolated worktree, fast-forwards, verifies (rolls back on failure) |

## Permissions during update

- **macOS / Linux:** Writable installs need no elevation. Protected locations prompt for `sudo` in the terminal (or via masked prompt / stored **Machine sudo password** inside `/update`).
- **Windows:** Approve the UAC prompt if needed. Windows never prompts for a sudo password.
- **Windows updates are staged:** Close clai and reopen it after `/update` or `clai update` finishes. A background worker waits up to 2 minutes for processes holding the executable to exit, applies the update, verifies it, and writes the printed JSON receipt (`applied` or `failed`).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Update says "staged" on Windows | Exit all running clai windows and reopen. Check the printed JSON receipt path for `applied` or `failed`. |
| Staged update timed out on Windows | Close every clai process holding the executable and re-run `clai update`. |
| Dirty or divergent source checkout refused | Commit/stash or switch to the clean upstream-tracking branch, then re-run `clai update`. |
| Unknown installation / ambiguous wrapper refused | Update manually using the package manager or installer you originally used (check `which clai` / `where clai`). |
| Permission denied in non-interactive mode | Run `clai update` interactively from a terminal so `sudo` or UAC can prompt, or save **Machine sudo password** in `/creds`. |
| Want to disable update checks | Set `CLAI_OFFLINE=1` or `CLAI_NO_UPDATE_CHECK=1`, or run `clai config set offline true`. |
