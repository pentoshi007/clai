# MCP servers

[← Back to README](README.md)

MCP connects clai to external local programs and remote services. Both Classic and OpenTUI share the same connections, sign-in flows, and confirmation rules.

## Quick setup

Run `/mcp` to open the picker. Enter secrets in masked fields only — never in chat, slash arguments, URLs, or JSON files.

- **Guided add (`/mcp add guided`):** Step-by-step HTTP, SSE, or stdio setup without writing JSON.
- **Catalog preset (`/mcp add <name>`):** Uses a built-in template, reusing exported env vars and prompting for missing values.
- **JSON definition (`/mcp add`):** Paste one server object into `.clai/mcp.json`. Use `${input:key}` for secrets.
- **Update credentials (`/mcp setup <server>`):** Supply missing values or replace keys.

Activate a server in a prompt:

```text
@mcp:docs Find the API docs for this project.
```

Submitting `@mcp:<server>` keeps that server active for follow-up turns until you change it, run `/mcp off`, or run `/mcp all` (which selects all live servers). Read-only tools work in `ask` mode; mutating tools follow your permission policy in `agent` mode.

| Command | Purpose |
| --- | --- |
| `/mcp` | Open the server picker |
| `/mcp <server>` | Start a server and insert `@mcp:<server>` in the draft |
| `/mcp setup [server]` | Configure credentials, variables, or built-in settings |
| `/mcp add [guided\|<catalog>]` | Add via guided flow, pasted JSON, or catalog preset |
| `/mcp manage <server>` | Manage server options (e.g. Gmail permission level) |
| `/mcp login <server>` | Start OAuth sign-in |
| `/mcp clear <server>` | Forget saved inputs and stop the connection (keeps the server definition) |
| `/mcp logout <server>` | Clear saved OAuth tokens |
| `/mcp remove <server>` | Delete a clai-managed server definition |
| `/mcp list` / `/mcp status` | Inspect discovered servers, winning config source, and errors |
| `/mcp tools [server]` | Browse a server's tools |
| `/mcp locations` | Show discovered config file paths |
| `/mcp start` / `stop` / `reconnect <server>` | Control one server connection |
| `/mcp refresh` | Reload config files |
| `/mcp all` / `/mcp off` | Enable all live servers / disable active selection |

## Built-in servers

`chrome`, `firefox`, `caido`, and `zap` are built in — no JSON needed. Set `CLAI_MCP_BUILTINS=off` to hide them, or a comma-separated list (e.g. `CLAI_MCP_BUILTINS=chrome,firefox`) to keep only those. A configured server with the same name always overrides the built-in.

| Server | Command | Requirements |
| --- | --- | --- |
| Chrome | `/mcp chrome` | Local Chrome/Chromium (`CLAI_CHROME_PATH` if nonstandard) |
| Firefox | `/mcp firefox` | Local Firefox 153+ (`CLAI_FIREFOX_PATH` if nonstandard) |
| Caido | `/mcp caido` | Running local Caido + local access token or saved Caido MCP login |
| ZAP | `/mcp zap` | Running local ZAP with MCP Integration + Security Key |

First use downloads pinned helper packages into `~/.clai/tools/mcp` (set `CLAI_MCP_NODE` to pick a specific Node executable if needed). Built-in Chrome and Firefox use **isolated headless profiles**, not your regular signed-in browser.

For your **signed-in Chrome**, use `agent-browser` instead. In the Default profile of Chrome 144+, open `chrome://inspect/#remote-debugging` and enable remote debugging. Click **Allow** when clai requests access. Turn it off when finished. See [browser automation](guides/usage.md#browser-automation).

If browser auto-detection fails, run `/mcp setup chrome` or `/mcp setup firefox` and enter the absolute executable path (not a macOS `.app` bundle).

### ZAP

Use ZAP's **MCP server settings**, not **Import MCP Server**.

1. Install **MCP Integration** from ZAP Marketplace → open **Options → MCP Integration**.
2. Check **Enable MCP Server** and **Require security key in Authorization header**. Note the port (default `8282`) and whether **Secure Only** is checked. Copy the **Security Key** and click **OK**.
3. Pick the URL (use the MCP port, **not** proxy port `8080`, and do **not** append `/mcp`):

| Secure Only | URL for `/mcp setup zap` |
| --- | --- |
| Checked (recommended) | `https://localhost:8282` (requires trusting ZAP's root CA below) |
| Unchecked | `https://localhost:8282` (with trusted CA) or `http://127.0.0.1:8282` (loopback only) |

For HTTPS, export ZAP's public root CA PEM from **Options → Network → Server Certificates** (no private key), then restart clai with it:

```sh
NODE_EXTRA_CA_CERTS="/absolute/path/to/zap-root-ca.pem" clai
```

Run `/mcp setup zap`, enter the URL, and paste the raw Security Key (no `Bearer` prefix, and not the regular ZAP API key). Verify with `/mcp tools zap`. Env-only alternative: `ZAP_MCP_KEY` (or `ZAP_MCP_SECURITY_KEY`) and optional `ZAP_MCP_URL`.

#### ZAP connection errors

| Symptom | Fix |
| --- | --- |
| `SELF_SIGNED_CERT_IN_CHAIN` | Restart clai with `NODE_EXTRA_CA_CERTS=/path/to/zap-root-ca.pem`, or (if **Secure Only** is off) run `/mcp setup zap` with `http://127.0.0.1:8282`. |
| Certificate expired / hostname mismatch | Check system clock, cert validity, and match the loopback hostname to the cert. Re-export CA if rotated. |
| HTTP `401` | Copy the current **Security Key** from **Options → MCP Integration** and paste it in `/mcp setup zap` without a prefix. |
| HTTP `403` | If using HTTP, check **Secure Only** — switch to `https://localhost:8282` with trusted CA. |
| Connection refused / timeout / `404` / `405` | Confirm ZAP is running, **Enable MCP Server** is checked, you clicked **OK**, port matches, and URL has no `/mcp` suffix. |
| HTTP `5xx` | Check ZAP's **Output** tab, wait until ready, then run `/mcp reconnect zap`. |

### Caido

1. Start local Caido and sign in (usually `http://127.0.0.1:8080`).
2. Run `/mcp setup caido`, enter the origin, and provide a **local instance** access token (not a `caido_` Cloud PAT) — or choose **Saved Caido MCP login** using the exact same hostname (`localhost` vs `127.0.0.1`).
3. Run `/mcp tools caido`. (Env-only alternative: `CAIDO_ACCESS_TOKEN` / `CAIDO_PAT` and `CAIDO_URL`.)

Both Caido and ZAP accept loopback origins only (`localhost`, `127.0.0.1`, `[::1]`) with no path, query, or embedded credentials.

## Burp Suite DAST

Run `/mcp add burp-dast` and enter your DAST dashboard HTTPS URL (or exact `/mcp/v1` endpoint).

- **Saved setup:** Export `DAST_API_KEY` before launching clai (saves the URL and env ref, not the key).
- **Session-only setup:** Leave `DAST_API_KEY` unset and enter the key in the masked prompt (nothing written to disk).

Use a read-only API user covering the sites/scans you want to review. Start with `@mcp:burp-dast Summarize existing findings for triage` or check `/mcp tools burp-dast`. Only read-only reporting tools are exposed.

## Gmail

Connects directly to Google's hosted Gmail MCP server (no local install or API key).

1. Create a **Desktop app** OAuth client via [Google's personal setup](https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true) with **Use this client for an AI-powered agent** checked. Copy the client ID and secret.
2. Run `/mcp add gmail`, choose a permission level (read-only / read+draft+send+organize / full access), and paste both values (or export `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`).
3. Complete Google sign-in. Over SSH, open the link on any device and paste the final `127.0.0.1` callback URL back into clai.
4. Test with `@mcp:gmail Summarize my unread mail from today`.

Change permissions later via `/mcp manage gmail` → **Change permissions**. Note: External OAuth apps left in Testing expire sign-ins after 7 days. Sensitive actions (like sending) show a Google approval prompt you must answer directly (`Esc` denies).

| Gmail symptom | Fix |
| --- | --- |
| Tools list fine, calls return `401` | Run `/mcp login gmail`. |
| `403` or `invalid token` | Verify **Use this client for an AI-powered agent** is on, both Gmail APIs are enabled, and all scopes were granted; re-run `/mcp login gmail`. |
| `redirect_uri_mismatch` | Client type is Web — recreate as a **Desktop app** client. |

## Catalog presets

Run `/mcp add <name>`, then `/mcp tools <name>`. `npx` presets need Node.js/npm; `fetch` needs `uv` (`uvx`).

| Preset | Requirements |
| --- | --- |
| `github`, `notion` | OAuth sign-in (GitHub also accepts `GITHUB_OAUTH_CLIENT_ID`) |
| `gmail` | Google Desktop OAuth client ID + secret ([setup](#gmail)) |
| `context7` | Optional `CONTEXT7_API_KEY` |
| `brave-search` | `npx` + `BRAVE_API_KEY` |
| `mongodb` | `npx` + `MDB_MCP_CONNECTION_STRING` |
| `slack` | `npx` + `SLACK_BOT_TOKEN` + `SLACK_TEAM_ID` |
| `memory`, `filesystem` | `npx` (optional `MEMORY_FILE_PATH` for `memory`) |
| `sequential-thinking`, `puppeteer` | `npx`, no credentials |
| `fetch` | `uvx`, no credentials |

## Custom configuration

Config files (JSON or JSONC) load in this order (nearest project directory wins within each tier):

1. `CLAI_MCP_CONFIG` (`:`-delimited on POSIX, `;` on Windows)
2. Project `.clai/mcp.json`, `.mcp.json`, `.github/mcp.json`, `.vscode/mcp.json`
3. User clai config, then Copilot / Claude / VS Code user configs

### Examples

```json
{
  "inputs": [
    { "id": "token", "type": "promptString", "description": "API token", "password": true }
  ],
  "servers": {
    "local-docs": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "your-mcp-server", "--root", "${workspaceFolder}"],
      "env": { "SERVICE_API_KEY": "${env:SERVICE_API_KEY}" },
      "connectTimeoutMs": 30000
    },
    "remote-bearer": {
      "url": "https://service.example.com/mcp",
      "auth": { "kind": "bearer", "token": "${input:token}" }
    },
    "remote-header": {
      "url": "https://search.example.com/mcp",
      "auth": { "kind": "header", "headers": { "X-API-Key": "${env:SEARCH_API_KEY}" } }
    },
    "public-server": {
      "url": "https://public.example.com/mcp",
      "auth": { "kind": "none" }
    }
  }
}
```

- Supported placeholders: `${env:NAME}`, `${env.NAME}`, `${input:id}`, `${workspaceFolder}`.
- Compatible formats: `servers`, `mcpServers`, bare maps, OpenCode-style `mcp`, `type: "local"|"remote"|"streamable-http"|"sse"`, `command: ["npx", ...]`, `environment`, `enabled: false` / `disabled: true`, `timeout`, `oauth: false` or `oauth: {"clientId", "scope"}`.
- Optional per-server tuning:
  - `timeoutMs`: call deadline in ms (default: unlimited for tool calls).
  - `connectTimeoutMs`: startup deadline in ms (default: 30000).
  - `tools`: allowlist of exposed tool names.
  - `alwaysLoad`: `true` or array of server-local tool names to prioritize in the catalog.
  - `prerequisites`: map of tool → prerequisite tool names for discovery.
  - `protocolVersion: "2026-07-28"`: enable stateless Streamable HTTP MCP revision.
- Optional env flags:
  - `CLAI_MCP_NATIVE_SEARCH=0`: disable native OpenAI/Anthropic tool search and use `mcp.tools` / `mcp.call` only.
  - `CLAI_MCP_CODE_MODE=1`: expose `mcp.execute` in agent mode for chaining 1–8 sequential read calls in one restricted snippet (90 s deadline).

### OAuth & SSH sign-in

Remote servers without explicit auth/headers use OAuth discovery when challenged. Run `/mcp login <server>` (or pick the sign-in row in `/mcp`). Over SSH or headless machines, open the printed link anywhere and paste the complete final callback URL (including `code` and `state`) back into clai.

Saved `${input:...}` answers live encrypted under `~/.clai/mcp-inputs/`; OAuth tokens live in `~/.clai/mcp-oauth/` (`0600` POSIX) and the OS keyring when available.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `mcp.json` is damaged | Open `/mcp` and select the **fix** entry (keeps a backup as `mcp.json.invalid-<time>`). |
| Server marked invalid | Check `/mcp list` for missing env vars, bad fields, or the winning source file. |
| Executable won't start | Install its runtime, check `PATH` and `cwd`, then `/mcp reconnect <server>`. |
| First connection times out | Increase `connectTimeoutMs` above `30000`. |
| Tool call times out | Remove or raise your explicit `timeoutMs` (default has no tool-call deadline). |
| `401 Unauthorized` | `/mcp login <server>` for OAuth, or `/mcp setup <server>` to replace a key. |
| Redirect error on HTTP endpoint | Update `url` to the final destination (redirects are refused to protect credentials). |
| OAuth registration unavailable | Configure a registered `clientId`, or switch to token/header auth. |
| Browser callback can't reach SSH host | Copy and paste the complete callback URL from the browser address bar into clai. |
| ZAP / Gmail error | See [ZAP connection errors](#zap-connection-errors) or [Gmail](#gmail). |
| Tool schema changed mid-turn | Retry in the next turn (or run `/mcp reconnect <server>`). |
