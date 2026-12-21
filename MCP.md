# MCP servers in clai

MCP connects clai to tools supplied by local programs and remote services. Both Classic and OpenTUI share the same connections, tool selection, confirmation rules, and sign-in flows. Connecting a server discovers its tools; selecting it makes those tools available to the current conversation.

## Quick setup

Open `/mcp` and choose a server from the catalog, or choose **add MCP server** and paste one named JSON server definition. Catalog entries prompt for required keys or start sign-in when needed. Custom definitions are merged into the project's `.clai/mcp.json`, preserving existing servers. Catalog entries with keys entered during setup are saved in user configuration rather than the project file.

Activate a configured server in a prompt:

```text
@mcp:docs Find the API documentation for this project.
```

Submitting an `@mcp:<server>` mention retains that selection for follow-up prompts, including `continue` after an interruption. Clearing or editing the draft does not disable tools used by the running turn. Selecting another server changes the selection for subsequent prompts; use `/mcp off` to turn it off explicitly or `/mcp all` to enable all ready servers. Read-only tools are available in ask mode. Tools that change external state follow the usual confirmation policy in agent mode.

| Command | Purpose |
| --- | --- |
| `/mcp` | Open the server picker, including setup and sign-in actions. |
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
| `/mcp zap` | A running local ZAP instance with the MCP Integration add-on, a trusted certificate and a security key. |

Choosing a server starts the connection and inserts a mention in the composer. Submit the prompt to select it. In agent mode you can also type a mention directly, for example `@mcp:firefox Show the open tabs`. In ask or plan mode, start it with `/mcp <name>` first. `/mcp all` selects live servers only. Listing, opening the picker and refreshing do not install dormant defaults. `/mcp off` hides tools; `/mcp stop <name>` closes a connection. Use `/mcp status` for errors and `/mcp start <name>` to retry. Restart clai after changing environment variables.

### Browser setup and first use

The [Chrome DevTools server](https://github.com/ChromeDevTools/chrome-devtools-mcp) and [Mozilla Firefox server](https://github.com/mozilla/firefox-mcp) use isolated, headless profiles, not your regular signed-in tabs. Browser path overrides must be absolute paths to executable files, not directories or macOS `.app` bundles. If Firefox reports that its process unexpectedly closed, verify that a current Firefox can start with a new temporary profile and that the temporary directory is writable.

On macOS, Windows and Linux (x64 and ARM64), initial setup may require network access and write access to the clai data directory. clai caches dependencies under `tools/mcp` there. The browser servers share a pinned npm lockfile and install with lifecycle scripts disabled. clai looks for a compatible Node.js and npm (use `CLAI_MCP_NODE` to specify an absolute Node executable) and can download a private, checksum-verified Node runtime from nodejs.org where supported. Firefox also uses a pinned geckodriver. Native helpers are downloaded from upstream GitHub releases and verified against bundled SHA-256 hashes. clai does not install the browser or desktop applications. On systems without a compatible portable runtime, install Node.js with npm locally.

### ZAP

1. Install the [MCP Integration add-on](https://www.zaproxy.org/docs/desktop/addons/mcp-integration/) in ZAP. Open **Options → MCP Integration**. Keep **Secure Only** and the security key enabled. Generate a key if necessary.
2. Set `ZAP_MCP_KEY` (or `ZAP_MCP_SECURITY_KEY`) in the environment that starts clai. Supply the raw key, **not** a `Bearer` prefix. The [default endpoint](https://www.zaproxy.org/blog/2026-04-02-zap-mcp-server/#configuration) is `https://localhost:8282` at the root, not `/mcp`. For another local port, set `ZAP_MCP_URL` to the corresponding origin.
3. Trust your own ZAP root CA before launching clai. For a Node.js installation, `NODE_EXTRA_CA_CERTS` can point to its exported PEM file. TLS verification stays enabled; clai does not retry over plaintext. HTTP 401 means you should check the key, not start OAuth.
4. Run `/mcp zap`, then `/mcp tools zap`. clai exposes the add-on's full tool set: spider, AJAX spider and active scan start/stop/status, contexts, history, reports, passive scan status, and the resource tools (`zap_list_resources` / `zap_read_resource`, covering `zap://alerts`, `zap://contexts`, `zap://history`, `zap://sites` and more). Tools that change state or send traffic follow clai's normal confirmation policy in agent mode; ask mode remains limited to tools the server marks read-only.

### Caido

Start Caido and set `CAIDO_ACCESS_TOKEN` (legacy `CAIDO_PAT`) to a **local instance** token, not a Caido Cloud token. An existing local [Caido MCP server](https://github.com/c0tton-fluff/caido-mcp-server) login is also supported. The default is `http://127.0.0.1:8080`; change `CAIDO_URL` if the local instance listens on another port. The built-in runs the pinned server with its full default tool set (86 tools across history, replay, WebSocket, race, scopes, findings, automate, intercept, tamper, workflows, environments, admin and OOB toolsets; `--compact` only trims output schemas from the catalog). It does **not** pass `--read-only` or restrict toolsets. Mutating tools follow clai's normal confirmation policy in agent mode; ask mode remains limited to tools the server marks read-only. Upstream credential redaction stays on (`CAIDO_ALLOW_SENSITIVE_HEADERS=false`), so sensitive header values are masked in results. For upstream opt-ins such as `--code-mode`, `--plugins` or `--enforce-scope`, define your own `caido` server in MCP config, which takes precedence over the built-in. A successful server handshake does not itself confirm that Caido accepted the token.

Both integrations accept only loopback origins (`localhost`, `127.0.0.1` or `[::1]`) without embedded credentials, paths, queries or fragments. Keep keys out of prompts and project files. Tool results and browser results can be sent to your selected model provider.

## Burp Suite DAST

In Classic or OpenTUI, run `/mcp add burp-dast` or select **set up Burp Suite DAST** in `/mcp`. Enter your DAST dashboard's HTTPS URL or its exact `/mcp/v1` endpoint. This connects directly to [PortSwigger's built-in MCP server](https://portswigger.net/burp/documentation/dast/user-guide/using-ai/mcp-server); no local bridge or Burp desktop extension is needed.

- **Saved setup:** Set `DAST_API_KEY` in the environment that launches clai. Setup saves the endpoint and an environment-variable reference in your user MCP config, not the key itself.
- **Session-only setup:** If `DAST_API_KEY` is unset, enter the key in the masked prompt. No configuration or key is written to disk. Run setup again to replace the session's key or endpoint.

Use an API user with permission to view the sites, scans, and issues you want to review. To begin, submit `@mcp:burp-dast Summarize existing findings for triage`, or use `/mcp tools burp-dast` to see the available reports. clai exposes only supported reporting tools that declare themselves read-only; scan launches and other mutations are not available. If no supported tools are advertised, `/mcp status` explains why the integration is not ready. Use `/mcp reconnect burp-dast` after a server restart.

## Transports and credentials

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

A remote server without an explicit auth block uses OAuth discovery when authentication is required. Connection startup and tool calls can reuse or refresh stored credentials, but do not launch a fresh interactive sign-in. Choose the sign-in row in `/mcp`, run `/mcp login <server>`, or complete a catalog server's setup to authorize access.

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

Use the service's registered redirect URI `http://127.0.0.1:8765/callback` with this example. Omit `clientSecret` for a public client. Supported token endpoint methods are `none`, `client_secret_basic`, and `client_secret_post`; clai also uses the authorization server's advertised method when possible. `authorizationServer` and `resource` can be set when the service requires explicit discovery or audience settings.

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

`tools` can restrict a server to an array of tool names. `${env:NAME}` and `${workspaceFolder}` are resolved before connecting; missing variables appear as configuration errors in `/mcp list`.

Configuration is discovered in this precedence order:

1. Files listed by `CLAI_MCP_CONFIG`, separated by the OS path delimiter (`:` on POSIX, `;` on Windows).
2. Project `.clai/mcp.json`, `.mcp.json`, repository `.github/mcp.json`, and `.vscode/mcp.json`.
3. User clai configuration, then supported Copilot, Claude, and VS Code user configurations.

Within the same source category, the nearest project directory wins. Duplicate names and equivalent server connections are shown as shadowed entries. To reuse another tool's configuration explicitly, point `CLAI_MCP_CONFIG` at that file; clai does not rewrite the source merely by reading it.

## Context use and caching

Native provider requests use a fixed MCP control interface. Selecting a server or updating its catalog keeps that interface stable; the current selection and catalog are supplied through conversation context. Each turn retains the tool contracts it started with. Enabling a server during a turn also retains its newly discovered tools for that turn, so background draft updates cannot make a valid parallel batch lose its targets. Server notifications update the catalog for subsequent turns; existing retained contracts are preserved.

MCP discovery, selection changes, reconnects, and authentication results are appended after the existing conversation. They do not replace the leading system instructions, native tool definitions, or previously submitted messages. This preserves the reusable request prefix within the same provider, model, and session. Actual cache hits depend on the provider's support and cache lifetime; compaction or a model change can establish a different prefix.

Small catalogs include compact descriptions and schemas. When the catalog exceeds its inline budget, clai defers schemas to `mcp.tools`, which searches names and descriptions and returns bounded pages. Discovery returns the original schemas and full descriptions, including field instructions, examples, and tool prerequisites. Exact tool names are prioritized over incidental description matches. The agent can narrow a query to one server, follow a cursor, and call any selected tool through `mcp.call`. A cursor is invalidated when its catalog or query changes, so paging cannot silently skip tools.

Discovery labels each tool as active, inactive with its exact enable action, or changed during the current turn. In ask mode, mutating tools are marked unavailable; selecting servers and signing in require agent mode or the user's `/mcp` commands. The agent is instructed to inspect full details before using unfamiliar tools, reuse unchanged schemas and identifiers returned by earlier calls, follow documented dependencies, and send required fields as correctly typed JSON values. A changed schema or safety contract requires a new turn; discovering a tool does not silently select its server.

Schema constraints, references, alternatives, and definitions are retained. Long descriptions are shortened for model context. When **Save command outputs** is enabled in `/settings`, large tool results and oversized catalog pages also use output artifacts, allowing the agent to read further detail while keeping saved output available to the transcript and UI. Automatic saving is off by default; without it, bounded tool context and in-session transcript output remain available without creating an output file. Structured results, images, and resource links are preserved through the MCP result path.

MCP servers must be trusted before their tools are used. Their descriptions and results are treated as external data, and mutation confirmations apply to the actual target tool. An in-flight call is rejected if its schema or safety annotations change underneath the retained catalog.

## Troubleshooting

| Symptom | Action or behavior |
| --- | --- |
| Server is invalid | Check `/mcp list` for missing environment variables, malformed fields, or the winning config source. |
| Executable cannot start | Install its runtime, check `PATH` and `cwd`, then use `/mcp reconnect <server>`. |
| First connection is slow | Increase `connectTimeoutMs` if package installation or startup needs more than the default 30 seconds. |
| A tool exceeds its deadline | Tool calls have no default deadline. Remove or increase an explicitly configured `timeoutMs`, and check for server-side limits. Timed-out requests are cancelled, not automatically replayed. |
| Server returns 401 | Use `/mcp login <server>` for OAuth, or correct its API key/header configuration. |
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
