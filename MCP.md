# MCP servers in clai

MCP connects clai to tools supplied by local programs and remote services. Both Classic and OpenTUI share the same connections, tool selection, confirmation rules, and sign-in flows. Connecting a server discovers its tools; selecting it makes those tools available to the current conversation.

## Quick setup

Open `/mcp` in Classic or OpenTUI. For [ZAP](#zap), run `/mcp setup zap` directly. Enter secrets only in masked fields, never in chat, slash command arguments, URLs or the JSON editor.

- **Configure credentials and inputs** changes an existing connection. Pick a server to supply missing values or replace a key. Press Esc to cancel before saving.
- **Add MCP server · guided** asks for the transport, name and connection details. For HTTP or SSE, use **Bearer token** for a raw token, **Custom headers** for named keys or a full `Authorization` value, **OAuth** for interactive sign-in, or **No authentication**. For local programs, put the executable on the first line and each argument on its own line. Enter header or variable names separated by commas, then enter each value separately.
- **Add MCP server** accepts one JSON or JSONC definition. Use `${input:key}` for a value you want clai to request. Custom definitions go in the project's `.clai/mcp.json`.
- **Add a catalog entry** to use a preset. clai reuses configured environment variables, prompts for missing required fields and lets you skip optional ones. If you enter values, the preset with references goes in your user configuration instead of the project file.

Activate a configured server in a prompt:

```text
@mcp:docs Find the API documentation for this project.
```

Submitting an `@mcp:<server>` mention retains that selection for follow-up prompts, including `continue` after an interruption. Clearing or editing the draft does not disable tools used by the running turn. Selecting another server changes the selection for subsequent prompts; use `/mcp off` to turn it off explicitly or `/mcp all` to enable all ready servers. Read-only tools are available in ask mode. Tools that change external state follow the usual confirmation policy in agent mode.

| Command | Purpose |
| --- | --- |
| `/mcp` | Open the server picker, including setup and sign-in actions. |
| `/mcp setup [server]` | Choose a server or configure its credentials, variables or built-in settings directly. |
| `/mcp clear <server>` | Forget this configuration's saved inputs and stop the connection. Does not remove the server, change environment variables or revoke OAuth grants. |
| `/mcp add guided` | Add an HTTP, SSE or stdio server without writing JSON. |
| `/mcp add` | Paste one server's JSON configuration. |
| `/mcp add <catalog-name>` | Set up a server from the built-in catalog. |
| `/mcp list` | Inspect discovered servers, their sources, and connection details. |
| `/mcp status` | Show the current selection and connection status. |
| `/mcp tools [server]` | Browse available tools in the UI. |
| `/mcp login <server>` | Start OAuth sign-in explicitly. |
| `/mcp reconnect <server>` | Reconnect one server and load its current tools. |
| `/mcp stop <server>` | Stop a connection for this session and remove its tools from requests. |
| `/mcp start <server>` | Reconnect a stopped server. |
| `/mcp refresh` | Reload configuration and reconnect configured servers. |

## Built-in servers

Chrome, Firefox, Caido and ZAP appear as **available** in `/mcp` on new installations and after updating clai. No project file or `mcp.add` is needed. A configured server with the same name takes precedence, even when disabled or invalid. Set `CLAI_MCP_BUILTINS=off` to hide the defaults, or use a comma-separated list such as `chrome,firefox` to keep only those defaults. Explicit configurations are unaffected.

| Command | What you need |
| --- | --- |
| `/mcp chrome` | A current local Chrome installation, or Chromium on Linux. Set `CLAI_CHROME_PATH` for a nonstandard executable. |
| `/mcp firefox` | Local Firefox 153 or newer. Set `CLAI_FIREFOX_PATH` for a nonstandard executable. |
| `/mcp caido` | A running local Caido instance and a local access token or existing Caido MCP login. |
| `/mcp zap` | A running local ZAP instance with MCP Integration and its Security Key. For HTTPS, [trust ZAP's root CA](#zap) first. |

Choosing a server starts the connection and inserts a mention in the composer. Submit the prompt to select it. In agent mode you can also type a mention directly, for example `@mcp:firefox Show the open tabs`. In ask or plan mode, start it with `/mcp <name>` first. `/mcp all` selects live servers only. Listing, opening the picker and refreshing do not install dormant defaults. `/mcp off` hides tools; `/mcp stop <name>` closes a connection. Use `/mcp status` for errors and `/mcp start <name>` to retry. Restart clai after changing environment variables.

### Browser setup and first use

Install the browser itself, then run `/mcp chrome` or `/mcp firefox`. Neither needs an API key. If auto-detection fails, run `/mcp setup chrome` or `/mcp setup firefox` and enter the executable's absolute path. On macOS, typical paths are `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` and `/Applications/Firefox.app/Contents/MacOS/firefox`. Check the connection with `/mcp tools chrome` or `/mcp tools firefox`. Use `/mcp clear <name>` to go back to auto-detection or an environment override.

The [Chrome DevTools server](https://github.com/ChromeDevTools/chrome-devtools-mcp) and [Mozilla Firefox server](https://github.com/mozilla/firefox-mcp) use isolated, headless profiles, not your regular signed-in tabs. Browser path overrides must be absolute paths to executable files, not directories or macOS `.app` bundles. If Firefox reports that its process unexpectedly closed, verify that a current Firefox can start with a new temporary profile and that the temporary directory is writable.

On macOS, Windows and Linux (x64 and ARM64), initial setup may require network access and write access to the clai data directory. clai caches dependencies under `tools/mcp` there. The browser servers share a pinned npm lockfile and install with lifecycle scripts disabled. clai looks for a compatible Node.js and npm (use `CLAI_MCP_NODE` to specify an absolute Node executable) and can download a private, checksum-verified Node runtime from nodejs.org where supported. Firefox also uses a pinned geckodriver. Native helpers are downloaded from upstream GitHub releases and verified against bundled SHA-256 hashes. clai does not install the browser or desktop applications. On systems without a compatible portable runtime, install Node.js with npm locally.

### ZAP

**Use ZAP's server settings, not Import MCP Server.** [Import](https://www.zaproxy.org/docs/desktop/addons/mcp-integration/) makes ZAP a client of another server. The secret in that dialog does not configure ZAP's own listener.

1. Install **MCP Integration** from the ZAP Marketplace. Open [Options → MCP Integration](https://www.zaproxy.org/docs/desktop/addons/mcp-integration/mcp-options/) and check **Enable MCP Server**. Note the port (default `8282`) and whether **Secure Only** is checked.
2. Check **Require security key in Authorization header**. Copy the **Security Key** from this screen, click **OK** and leave ZAP running. If the key appeared in a screenshot or chat, click **Generate** first and use the new key.
3. Choose the URL below. Replace `8282` with your MCP port. Do not use ZAP's proxy port (usually `8080`) or append `/mcp`.

| Secure Only | URL to enter in `/mcp setup zap` |
| --- | --- |
| Checked (recommended) | `https://localhost:8282` requires clai to trust your ZAP root CA. |
| Unchecked | HTTPS still works with a trusted CA. For local HTTP, replace the **entire** URL with `http://127.0.0.1:8282`. HTTP sends the key unencrypted. Use it only on loopback. |

For HTTPS, open [Options → Network → Server Certificates](https://www.zaproxy.org/docs/desktop/addons/network/options/servercertificates/) in ZAP. Save your own public root CA certificate in PEM format, without the private key. Exit clai and start it from your terminal with the actual certificate path. For example, with Node.js on macOS or Linux:

```sh
NODE_EXTRA_CA_CERTS="/absolute/path/to/zap-root-ca.pem" clai
```

Run `/mcp setup zap`, enter the URL and paste the Security Key into the masked field. clai sends it directly as `Authorization`. Do not add `Bearer` or use the regular ZAP API key. Run `/mcp tools zap` to verify that tools appear. On later launches, `/mcp zap` reuses your saved settings.

#### ZAP connection errors

If the toast disappears, run `/mcp status`. Use `/mcp setup zap` to change the URL or key. Use `/mcp reconnect zap` to retry unchanged settings after fixing ZAP.

| Symptom | What to do |
| --- | --- |
| Untrusted TLS certificate (`SELF_SIGNED_CERT_IN_CHAIN`) | The TLS handshake failed before ZAP could check your key. Restart clai with the CA file as shown above. If **Secure Only** is already off, you can instead run `/mcp setup zap` and enter `http://127.0.0.1:8282`. Unchecking the box alone does not change clai's saved HTTPS URL. |
| Certificate expired or hostname mismatch | Check your clock, the certificate validity in **Server Certificates**, and the hostname in `/mcp setup zap`. Use a loopback name covered by the certificate. If the root CA changed, export it again and restart clai. |
| HTTP 401 in clai | ZAP answered but rejected the key. Copy the current **Security Key** from **Options → MCP Integration** and paste it into `/mcp setup zap` without a prefix. A separate request sent without a key is expected to return 401. |
| HTTP 403 | Over HTTP, check **Secure Only**. If checked, use `https://localhost:8282` and trust the CA. If already using HTTPS, verify the MCP port and key. |
| Connection refused, timeout or HTTP 404/405 | Check that ZAP is running, **Enable MCP Server** is checked and you clicked **OK**. Compare the port with the one in `/mcp setup zap`. Use the server root, not `/mcp`. |
| HTTP 5xx | Check ZAP's **Output** tab for add-on errors. Once the server is ready, run `/mcp reconnect zap`. |

clai never switches to HTTP automatically. Keep TLS verification enabled. For an environment-only setup, set `ZAP_MCP_KEY` (alias `ZAP_MCP_SECURITY_KEY`) and optionally `ZAP_MCP_URL` before starting clai. Saved setup values take precedence until you run `/mcp clear zap`.

### Caido

1. Start your local Caido instance and sign in. Note its URL, normally `http://127.0.0.1:8080`.
2. Run `/mcp setup caido`, enter that origin and supply a **local instance** access token, not a `caido_` Cloud PAT. If you already signed in with the [Caido MCP server](https://github.com/c0tton-fluff/caido-mcp-server), choose **Saved Caido MCP login**. Use the same hostname and port as the saved login; `localhost` and `127.0.0.1` can have different logins.
3. Check `/mcp tools caido`. This verifies the MCP handshake, not the token's validity. If Caido rejects an expired token, repeat setup or refresh your saved login.

You can also set `CAIDO_ACCESS_TOKEN` (legacy `CAIDO_PAT`) and `CAIDO_URL` before launching clai. The built-in uses the full default tool set with compact schemas and keeps sensitive-header redaction enabled. Mutating tools follow the normal confirmation policy. A custom `caido` configuration takes precedence over the built-in.

Both integrations accept only loopback origins (`localhost`, `127.0.0.1` or `[::1]`) without embedded credentials, paths, queries or fragments. Keep keys out of prompts and project files. Tool results and browser results can be sent to your selected model provider.

## Burp Suite DAST

In Classic or OpenTUI, run `/mcp add burp-dast` or select **set up Burp Suite DAST** in `/mcp`. Enter your DAST dashboard's HTTPS URL or its exact `/mcp/v1` endpoint. This connects directly to [PortSwigger's built-in MCP server](https://portswigger.net/burp/documentation/dast/user-guide/using-ai/mcp-server); no local bridge or Burp desktop extension is needed.

- **Saved setup:** Set `DAST_API_KEY` in the environment that launches clai. Setup saves the endpoint and an environment-variable reference in your user MCP config, not the key itself.
- **Session-only setup:** If `DAST_API_KEY` is unset, enter the key in the masked prompt. No configuration or key is written to disk. Run setup again to replace the session's key or endpoint.

Use an API user with permission to view the sites, scans, and issues you want to review. To begin, submit `@mcp:burp-dast Summarize existing findings for triage`, or use `/mcp tools burp-dast` to see the available reports. clai exposes only supported reporting tools that declare themselves read-only; scan launches and other mutations are not available. If no supported tools are advertised, `/mcp status` explains why the integration is not ready. Use `/mcp reconnect burp-dast` after a server restart.

## Gmail

clai connects directly to [Google's hosted Gmail MCP server](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server). There is nothing to install and no API key: you sign in with Google, using an OAuth client you own.

1. Open Google's [personal setup for a Desktop app](https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true). Choose or create a project, keep **Use this client for an AI-powered agent** selected, and continue. Google enables the APIs and shows a client ID and secret.
2. Run `/mcp add gmail`, choose what clai may do, and enter both values. They are saved encrypted. You can instead export `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` before starting clai.
3. Approve the Google sign-in. On a desktop the browser opens and returns to clai. Over SSH, open the link on any device; when the final `127.0.0.1` page fails to load, copy its full address into clai's sign-in dialog.
4. Try `@mcp:gmail Summarize my unread mail from today`.

Repeat steps 2 and 3 on each machine; the same OAuth client works everywhere. clai refreshes the sign-in automatically.

Use a **Desktop app** client. For a Workspace account that needs manual setup, follow Google's guide to enable the Gmail API and Gmail MCP API and configure the consent screen. An External app left in Testing has sign-ins that expire after seven days.

Google may ask you to approve sensitive actions such as sending. clai shows that form to you directly and the model cannot answer it. Escape denies the action. This is in addition to clai's own confirmation. One-shot runs cannot show the form, so those calls fail safely. Review or revoke saved approvals in Google Workspace Studio.

Setup offers three permission levels: read only; read, draft, send and organize; or full access with mail filters. Change it later with `/mcp manage gmail` → **Change permissions**. A client that was set up manually must also allow those scopes in its data access settings. Email is untrusted content that can contain hidden instructions, and results are sent to your selected model provider.

| Symptom | Fix |
| --- | --- |
| Tools are listed but calls return 401 | Google lists tools without a sign-in. Run `/mcp login gmail`. |
| 403 or "invalid token" | Check **Use this client for an AI-powered agent**, that both Gmail APIs are enabled, and that you granted every permission. Run `/mcp login gmail` to grant missing ones. |
| `redirect_uri_mismatch` | The client is a Web application. Create a Desktop app client. |

## Catalog setup

Run `/mcp add <name>` and then `/mcp tools <name>`. For `npx` presets install Node.js with npm. For `fetch` install `uv` so that `uvx` is on your path.

| Name | Setup |
| --- | --- |
| `github`, `notion` | Complete OAuth sign-in. GitHub can also take your OAuth App client ID (`GITHUB_OAUTH_CLIENT_ID`). |
| `gmail` | Your Google OAuth client ID and secret, then Google sign-in. See [Gmail](#gmail). |
| `context7` | Use the default or enter an optional `CONTEXT7_API_KEY`. clai sends the [Bearer header](https://github.com/upstash/context7) for you. |
| `brave-search`, `mongodb` | `npx` plus `BRAVE_API_KEY` or the `MDB_MCP_CONNECTION_STRING` connection URI, respectively. |
| `slack` | `npx`, a bot token (`SLACK_BOT_TOKEN`) and a workspace ID (`SLACK_TEAM_ID`). |
| `memory`, `filesystem` | `npx`. Memory accepts an optional `MEMORY_FILE_PATH`; Filesystem starts with the current workspace. |
| `sequential-thinking`, `puppeteer`, `fetch` | No input credentials. The first two use `npx`; Fetch uses `uvx`. |

## Transports and credentials

### Private inputs

If an existing server is missing credentials, run `/mcp setup <name>`. For a URL-only server, choose **Bearer token**, **Raw Authorization** (the complete value), or **Custom headers**. For a local program, supply environment variable names and their values. For a server that already uses variables, setup prompts for those inputs. Check the destination and source before entering anything.

For example, paste this in `/mcp add` and answer the two prompts. You can also use `promptString` with `password: false` for a visible non-secret field. Undeclared `${input:…}` values are masked by default.

```json
{
  "inputs": [
    { "id": "region", "type": "pickString", "options": ["us", "eu"] },
    { "id": "key", "type": "promptString", "description": "Service API key", "password": true }
  ],
  "servers": {
    "service": {
      "url": "https://service.example.com/mcp",
      "auth": { "kind": "header", "headers": { "X-Region": "${input:region}", "X-API-Key": "${input:key}" } }
    }
  }
}
```

clai stores setup answers encrypted in `mcp-inputs/` under its user data directory (normally `~/.clai`). Protect that directory: the local encryption key lives there too. The vault is separate from OAuth and `/creds`. Built-in settings override startup variables until cleared. Custom answers are bound to the server name, source file and configuration; changing a definition or its referenced environment can require setup again. Discovery and agent calls never prompt for input. Use placeholders rather than literal secrets, especially in arguments, URLs and defaults. A program's arguments can be visible to other processes even after substitution.

### Local programs

Stdio servers run as child processes, exchanging MCP messages over stdin and stdout. Install the server's required runtime or executable first. Arguments are passed separately, with no shell interpolation.

```json
{
  "servers": {
    "docs": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "your-mcp-server", "--root", "${workspaceFolder}"],
      "env": {
        "SERVICE_API_KEY": "${env:SERVICE_API_KEY}"
      },
      "connectTimeoutMs": 30000
    }
  }
}
```

Commands such as `npx` and `uvx` resolve through the process environment, including Windows command shims. Set `cwd` when a server needs a particular working directory. Environment credentials stay in the server process and are redacted from supported configuration displays.

MCP tool calls have no default execution or output-stall deadline. Long-running calls wait for the server's result unless you cancel them. Set a server's optional `timeoutMs` to impose a deadline in milliseconds; it covers the call and any reconnect/retry together. Omit it to leave tool execution unlimited. Connection startup, catalog discovery, authentication and shutdown retain their separate safeguards. A server or network can still terminate a request.

### Remote services with API keys

Streamable HTTP is the default for a URL. Use `auth.kind: "bearer"` for a bearer token, or `auth.kind: "header"` for a service-specific key header:

```json
{
  "servers": {
    "tickets": {
      "url": "https://service.example.com/mcp",
      "auth": {
        "kind": "bearer",
        "token": "${env:SERVICE_TOKEN}"
      }
    },
    "search": {
      "url": "https://search.example.com/mcp",
      "auth": {
        "kind": "header",
        "headers": {
          "X-API-Key": "${env:SEARCH_API_KEY}"
        }
      }
    }
  }
}
```

Top-level `headers` are also accepted. Use `auth.kind: "none"` to disable OAuth discovery for a public service. For a legacy HTTP+SSE endpoint, set `type: "sse"`. clai can try the alternate HTTP/SSE transport when the endpoint rejects the initial transport with a compatibility status.

### OAuth sign-in

A remote server without explicit auth or a recognized credential header uses OAuth discovery when authentication is required. Connection startup and tool calls can reuse or refresh stored credentials, but do not launch a fresh interactive sign-in. Choose the sign-in row in `/mcp`, run `/mcp login <server>`, or complete a catalog server's setup to authorize access.

On a desktop, clai can open the authorization page and receive its local callback automatically. The sign-in dialog also shows the URL and accepts a complete callback URL, so browser launching is optional.

Over SSH or on a machine without a browser:

1. Start `/mcp login <server>` and open the displayed link on your phone or computer.
2. Complete sign-in. If the final localhost page cannot load, copy its full URL from the browser's address bar.
3. Paste that URL into clai's sign-in dialog, including `code` and `state`. clai verifies that it belongs to the pending request and exchanges the code using PKCE.

When the authorization server advertises device-code sign-in, clai shows a verification URL and a user code instead. Open the URL on any device, approve access, and clai completes sign-in automatically. The server must supply this flow; it cannot be synthesized for servers that only offer browser redirects.

Some services require a registered OAuth client rather than dynamic registration:

```json
{
  "servers": {
    "workspace": {
      "url": "https://service.example.com/mcp",
      "auth": {
        "kind": "oauth",
        "clientId": "${env:MCP_CLIENT_ID}",
        "clientSecret": "${env:MCP_CLIENT_SECRET}",
        "scopes": ["read", "write"],
        "callbackPort": 8765,
        "tokenEndpointAuthMethod": "client_secret_basic"
      }
    }
  }
}
```

Use the service's registered redirect URI `http://127.0.0.1:8765/callback` with this example. Omit `clientSecret` for a public client. Supported token endpoint methods are `none`, `client_secret_basic`, and `client_secret_post`; clai also uses the authorization server's advertised method when possible. `authorizationServer` and `resource` can be set when the service requires explicit discovery or audience settings. `authorizationParams` adds provider-specific sign-in parameters, such as `{ "access_type": "offline" }`. Set `deviceFlow: false` when a provider advertises device codes but does not allow them for the scopes you need.

Set a server's `protocolVersion` to `"2026-07-28"` to use the stateless MCP revision over Streamable HTTP, including approval forms requested by the server. Other servers keep the default handshake. Tools that rely on `x-mcp-header` parameter headers are not supported yet.

OAuth credentials are scoped by resource, authorization server, and configured client identity. Expanding requested scopes requires authorization for the new grant. Refreshes are coordinated across terminals so rotating refresh tokens are consumed once. Credentials are retained in restricted local files under `~/.clai/mcp-oauth/` and mirrored to the OS keyring when available. Existing `mcp-oauth.json` credentials remain readable and are migrated as used. These local files contain plaintext secrets; POSIX permissions are `0600` for files and `0700` for directories.

## Configuration compatibility

clai reads JSON and JSONC configuration. It accepts `servers`, `mcpServers`, a bare server map, and OpenCode-style `mcp` maps. A pasted definition may also use a top-level `name` alongside its server fields.

| Compatible field | clai behavior |
| --- | --- |
| `type: "local"` | Stdio transport. |
| `type: "remote"` or `"streamable-http"` | Streamable HTTP transport. |
| `command: ["npx", "-y", "server"]` | First entry is the executable; remaining entries are arguments. |
| `environment` | Alias for a stdio server's `env`. |
| `enabled: false` | Disable the server; `disabled: true` is also accepted. |
| `timeout` | Alias for `timeoutMs`, in milliseconds. |
| `oauth: false` | Disable OAuth discovery. |
| `oauth: {"clientId": "…", "scope": "read"}` | Compatible OAuth configuration; native `auth` takes precedence. |

`tools` can restrict a server to an array of tool names. `${env:NAME}`, `${env.NAME}`, `${input:id}` and `${workspaceFolder}` are resolved before connecting. If a variable is missing, check `/mcp status` and run `/mcp setup <server>`. An answer to a missing environment reference applies only to that server; it does not change your shell.

Configuration is discovered in this precedence order:

1. Files listed by `CLAI_MCP_CONFIG`, separated by the OS path delimiter (`:` on POSIX, `;` on Windows).
2. Project `.clai/mcp.json`, `.mcp.json`, repository `.github/mcp.json`, and `.vscode/mcp.json`.
3. User clai configuration, then supported Copilot, Claude, and VS Code user configurations.

Within the same source category, the nearest project directory wins. Duplicate names and equivalent server connections are shown as shadowed entries. To reuse another tool's configuration explicitly, point `CLAI_MCP_CONFIG` at that file; clai does not rewrite the source merely by reading it.

## Context use and caching

clai retrieves every page of the server's tool list locally. That does not mean every schema is sent to the model. Small catalogs include compact descriptions and schemas. Larger ones list names by server, with simple signatures when they fit. A common prefix can be factored out. If even the names exceed the budget, the index is explicitly marked partial and includes examples and keywords where space permits. `mcp.tools` can still search the entire connected catalog.

The portable interface keeps the control definitions stable. Changes to selection, catalog and hints are appended after earlier messages. The current turn retains the contracts it started with and adopts newly enabled tools. A draft change cannot invalidate a parallel batch already using that selection. A changed schema or safety contract requires a new turn.

### Pinning and prerequisites

Add discovery options alongside a server's transport configuration in `.clai/mcp.json`. Use **server-local** names:

```json
{
  "servers": {
    "docs": {
      "command": "docs-server",
      "alwaysLoad": ["read_record"],
      "prerequisites": { "read_record": ["resolve_record"] }
    }
  }
}
```

- `alwaysLoad` accepts `true` for the server or an array of tools. Pinned schemas get priority in the selected server's catalog without adding changing functions to the stable request header. This does not start a server, select it, expand its `tools` allowlist or waive confirmation. Pin a small set. Complete name coverage takes priority if the directory barely fits; large sets can be partial.
- A prerequisite is included for discovery, **not executed automatically**. clai also recognizes explicit descriptions such as `Use resolve_record first` when that tool exists on the same server. A configured list overrides inference, including `[]` to disable it. Expansion is deduplicated, cycle-safe, limited to four dependency levels and subject to page and context budgets.

### Looking up tools

Exact names take priority. Other searches use a cached, field-normalized BM25 index over tool names, titles, server names, argument names and descriptions. Strong prompt matches, prerequisites and prior successful uses are considered for inline hints. Frequency and recency affect the order. The remaining context and serialized schema size limit the number of hints. Oversized definitions point back to `mcp.tools`.

A known active tool can be called immediately using `mcp.call`. For missing details, `mcp.tools` searches before paging and returns full descriptions, examples and constraints:

- `{"query":"refund status"}` ranks the connected catalog. An optional `server` scopes the lookup.
- `{"names":["mcp.docs.resolve_record","mcp.docs.read_record"]}` requests multiple exact schemas. Use 1–50 names instead of combining `names` with `query`.
- `{"server":"docs","namesOnly":true}` returns names and availability without schemas. For another page, repeat the same filters with the returned `cursor`. A single oversized definition can span pages. Restart without a cursor if selection, filters or definitions change.

Discovery does not select servers. It labels inactive tools with an activation action and marks mutating tools unavailable in ask mode. Before dispatch, clai checks common mistakes such as missing required fields, unsupported keys in closed schemas, wrong argument types and simple bounds. A **Not sent** response includes correction guidance; the server still validates complex schemas and references.

### Native search and compaction

| Route | How search results are loaded |
| --- | --- |
| [OpenAI Responses, GPT-5.4 and later](https://developers.openai.com/api/docs/guides/tools-tool-search) | Client-executed `tool_search`. clai returns matching functions in a `tool_search_output` paired by call ID, not in the static header. |
| [Anthropic Messages, Claude 4.5 and later](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool) | Client-side `mcp.search` returns `tool_reference` blocks. Matching definitions travel in the request with `defer_loading: true`. The deferred list can grow on the wire; Anthropic excludes these definitions from its initial prompt prefix. |
| Other routes, text mode, or native search disabled | `mcp.tools` and `mcp.call`. These also remain available on native routes. |

Set `CLAI_MCP_NATIVE_SEARCH=0` before starting clai to disable native discovery. A compatible request retry can drop native search if a provider rejects that feature. Search only exposes eligible active definitions. Native calls still use normal MCP authorization and argument checks.

The **summary request** replays the last successful request when its history, route and session still match and the request fits. It keeps the system instructions, tool definitions, tool choice, reasoning settings and previous messages. Only newer messages and the summary prompt are appended. For Anthropic, this also preserves the original cache breakpoints: searches completed since that request stay in the appended tool results instead of changing the deferred definitions in the header. If a full replay cannot fit, clai can use a shorter source. Route changes and compatibility retries can change the prefix. Cache hits depend on the provider, cache lifetime and minimum prefix size.

The **continuation** uses a condensed timeline. Automatic, manual, plan-to-implementation and mechanical compaction retain the latest MCP catalog and up to eight names from successful calls, loaded schemas and Code Mode. clai resolves these against the current selection and schemas within the new context budget. A tool whose native search result is no longer in history can still be called through `mcp.call` using the restored schema. The hint list stores no argument values. Compaction does not select a server or replay an operation.

### Optional Code Mode

Start clai with `CLAI_MCP_CODE_MODE=1` to expose `mcp.execute` in agent mode. It interprets a restricted JavaScript subset, not arbitrary host code. Example `code` value:

```js
const match = await call("mcp.docs.resolve_record", {title: "Delivery"});
const record = await call("mcp.docs.read_record", {id: match.id});
return {title: record.title, links: pluck(record.links, "url")};
```

Use 1–8 sequential reads on one active server, followed by a single return. JSON literals, previously bound results, property/index reads, array length and `pluck` are supported. No loops, imports, general JavaScript execution, host tools, REA, cross-server data transfer or mutating calls. The program uses the normal confirmation path; targets are checked before execution and again at dispatch. Errors and cancellation stop the chain. The program deadline is 90 seconds. Limits in characters: 8,000 source, 32,000 per argument object, 256,000 per intermediate response, 20,000 returned. Only the projected result goes back on success. Ask explicitly for a single MCP program when chaining matters; models may still choose separate calls.

Long descriptions are shortened for inline context. With **Save command outputs** enabled in `/settings`, large results can use output artifacts. Normal MCP calls preserve structured results, images and resource links. Use the normal call path for media. Only use trusted servers: descriptions and results remain external data, and read-only labels come from the server.

See [MCP utilization measurements](docs/mcp-utilization.md) for reproducible offline scores and paired live runs, including provider cache counters, latency and argument failures.

## Troubleshooting

| Symptom | Action or behavior |
| --- | --- |
| `mcp.json` is damaged | Run `/mcp` and choose the **fix** entry. Correct the file at the line shown, or start a new one and keep the old file as `mcp.json.invalid-<time>`. |
| Server is invalid | Check `/mcp list` for missing environment variables, malformed fields, or the winning config source. |
| Executable cannot start | Install its runtime, check `PATH` and `cwd`, then use `/mcp reconnect <server>`. |
| First connection is slow | Increase `connectTimeoutMs` if package installation or startup needs more than the default 30 seconds. |
| A tool exceeds its deadline | Tool calls have no default deadline. Remove or increase an explicitly configured `timeoutMs`, and check for server-side limits. Timed-out requests are cancelled, not automatically replayed. |
| ZAP certificate, port or key error | Match the toast in `/mcp status` to [ZAP connection errors](#zap-connection-errors). |
| Server returns 401 | Use `/mcp login <server>` for OAuth or `/mcp setup <server>` to replace a key. |
| `mcp.call` rejects a target locally | Follow the specific target or argument error. Use the exact name and JSON object from `mcp.tools`; enabling a server again does not repair malformed arguments or an unknown tool name. |
| OAuth registration is unavailable | Configure the service's registered `clientId`, or use a supported token/key authentication method. |
| Browser callback cannot reach the SSH host | Paste the complete final callback URL into the sign-in dialog. |
| Server redirects the MCP endpoint | Set `url` to the final endpoint. Transport redirects are refused to avoid forwarding credentials elsewhere. |
| Connection disappears | clai shares one reconnect among simultaneous failures. Read-only or idempotent calls can retry once; an ambiguous write is reported without replaying it, while the connection is repaired for later calls. |
| HTTP session expires | clai reinitializes the session before retrying the call rejected by the server. |
| Streamed HTTP response disconnects | When the server supplies event IDs, clai resumes using `Last-Event-ID` over GET rather than replaying the original POST. |
| Tool catalog changes during a turn | Inspect the current schema with `mcp.tools` and retry in a new turn. |

The MCP integration advertises the client capabilities it implements, including workspace roots. Unsupported server requests receive a protocol error promptly instead of leaving a tool call waiting indefinitely.

For the underlying protocols, see the [MCP transport specification](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports), [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization), and [OAuth device authorization grant](https://www.rfc-editor.org/rfc/rfc8628).
