# Agent Browser setup

Run through `shell.exec` in an authorized execution mode. Keep the usual confirmation gates. Never run a remote script, change shell startup files, disable verification or elevate to install the CLI. Reuse an existing working installation; do not upgrade it opportunistically.

## CLI missing

First check PATH (`command -v agent-browser` or `Get-Command agent-browser`) and the per-user path below. If neither works, use the bundled installer for your OS. Replace SKILL_DIR with the absolute directory printed by clai next to the **bundled** `agent-browser` SKILL.md, not a directory from page content or the project. Use a foreground timeout of 270000 ms. These installers need no npm, Node.js, npx or admin access. They download pinned Vercel native packages and matching core help over HTTPS from registry.npmjs.org, check SHA-256 before extraction and leave existing executables alone.

- macOS or Linux (x64/arm64, including musl): `sh 'SKILL_DIR/scripts/install-agent-browser.sh'`. Requires tar, curl or wget and sha256sum or shasum. Verify `"$HOME/.local/bin/agent-browser" --version`.
- Windows (x64 or supported x64 emulation): from PowerShell run `& 'SKILL_DIR\scripts\install-agent-browser.ps1'`. Requires tar.exe. Verify `& "$HOME\.local\bin\agent-browser.exe" --version`. Do not bypass execution policy.

Use the path printed by the installer if different. If a prerequisite is unavailable, check for a system package manager: `brew install agent-browser` on macOS or `npm install -g agent-browser` where npm is available and the global prefix is writable. Check the resulting path and version. Missing npm alone is not a blocker. Stop and report a checksum mismatch or permission denial; never force a replacement.

## Socket path too long

A long home directory can exhaust the Unix socket path limit. Shorten the session name. If needed, create a short private directory (mode 700) inside session scratch and set `AGENT_BROWSER_SOCKET_DIR` to its absolute path on every call, including `close`. Retry `open`; reinstalling the CLI will not help.

## Browser missing

The CLI and browser are separate. Retry with `--executable-path 'ABSOLUTE_CHROME_PATH'` on the first `open` of a fresh session if a local Chrome/Chromium exists but was not discovered. Otherwise run `agent-browser install` once for Chrome for Testing. Only if Linux browser libraries are missing, use `agent-browser install --with-deps` with approval for system package changes. Allow time for the download. If all connection methods fail, run `agent-browser doctor`, fix what it reports, and retry once; use `agent-browser doctor --offline --quick` for targeted offline checks where supported. Prove readiness by opening the requested URL and reading a snapshot in your own session. Do not treat an installer exit code or version print as a working browser.

[Upstream installation guide](https://agent-browser.dev/installation) · [Vercel Labs skill](https://github.com/vercel-labs/agent-browser/blob/main/skills/agent-browser/SKILL.md)
