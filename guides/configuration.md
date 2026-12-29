# Configuration, secrets, and privacy

[← Back to README](../README.md)

## Files and inspection

```sh
clai config                     # print config path and current JSON
clai config get <key>           # read one setting
clai config set <key> <value>   # update one setting
```

Default storage lives under `~/.clai/`:

| Path | Contents |
| --- | --- |
| `~/.clai/config.json` (platform config dir) | Settings shown by `clai config` |
| `~/.clai/sessions/` | One append-only log per saved session |
| `~/.clai/keys.json` | Plaintext recovery copy of provider keys/tokens (`0600` on POSIX) |
| `~/.clai/credentials/` | AES-256-GCM encrypted `/creds` vault + local master key |
| `~/.clai/mcp-inputs/` | Encrypted MCP `${input:...}` answers |
| `~/.clai/mcp-oauth/` | MCP OAuth tokens (`0600` on POSIX) |
| `~/.clai/tools/` | Managed MCP helpers, REA, Ghidra, JDK |
| `<OS temp>/clai/<session>/` | Per-session scratch (auto-cleaned after >10 days idle; override with `CLAI_SESSION_WORKSPACE_DIR`) |

## Common config keys

| Key | Default | Values / notes |
| --- | --- | --- |
| `defaultProvider` | `"free"` | Any configured provider ID |
| `defaultModel` | provider default | Set via `clai model <name>` or `/model` |
| `defaultIdentity` | `"developer"` | `"developer"` or `"hacker"` |
| `permissions` | `"full-access"` | `"default"`, `"auto-allow"`, or `"full-access"` |
| `saveToolOutputs` | `false` | Also in `/settings` (**Save command outputs**) |
| `privateMode` | `false` | Disable history/prompt persistence and durable detach |
| `historyRetentionLimit` | `0` | Max saved sessions (`0` = unlimited) |
| `providerFallback` | `false` | Cross-provider failover (`/fallback on\|off`) |
| `freeOnly` | `false` | Restrict fallback to free-category providers |
| `rtk` | `false` | Compress eligible foreground shell output (`/rtk on\|off`) |
| `offline` | `false` | Disable update checks |
| `disableKeychain` | `false` | Skip OS keyring, store keys in `keys.json` only |
| `activeSearchProvider` | `"duckduckgo"` | `"duckduckgo"`, `"brave"`, `"tavily"`, or `"exa"` |
| `toolCalling` | `"auto"` | `"auto"`, `"native"`, or `"text"` |
| `ollamaHost` | `"http://localhost:11434"` | Local Ollama endpoint |
| `pentestAuthorized` | `false` | Set via `clai authorize-pentest AGREE` |

**Save command outputs** (`/settings` → `saveToolOutputs`) is off by default: automatic tool-output files are not written (explicit capture files and background job logs still work). Private mode pauses it even when enabled.

## Private mode and retention

```sh
clai privacy status
clai privacy on                 # disable history, prompt journal & durable detach
clai privacy off
clai privacy retention 20       # keep newest 20 sessions (0 = unlimited)
clai privacy clear-history      # delete saved chat history
clai privacy clear-logs         # delete audit logs
clai privacy clear-artifacts    # delete saved outputs & session scratch folders
clai privacy clear-all          # delete history, logs, and artifacts
```

- `--no-history` enables private mode for one invocation only.
- Turning private mode on or lowering retention does **not** erase already-saved files; use the `clear-*` commands above (or `/privacy` in the UI).
- Scratch folders under `<OS temp>/clai/<session>/` auto-clean after more than 10 days of inactivity (active processes and recently modified files are skipped).

## Credential storage and `/creds`

- **Provider keys (`clai set`, `clai auth`):** Stored in the OS keyring when available and mirrored to `~/.clai/keys.json` (plaintext, `0600` on POSIX) as a recovery copy. Set `CLAI_DISABLE_KEYCHAIN=1` or `disableKeychain: true` to use the file only.
- **`/creds` vault:** Separate AES-256-GCM encrypted store under `~/.clai/credentials/` for arbitrary multiline secrets (SSH keys, tokens, passwords). `Ctrl+S` saves, `Esc` cancels.
  - Back up `~/.clai/credentials/` together with its master key; losing the key makes entries unreadable (protected via DPAPI on Windows, file permissions on macOS/Linux).
  - The model sees only entry IDs and titles until explicitly fetched (which sends that entry to the chosen provider, subject to permissions) — password-only entries can be sent directly to terminal prompts without exposing them to the model.
- **Machine sudo password (`/creds`):** Never returned to the model. Supplied directly to `sudo` stdin (including background jobs and detached sessions). If a stored password fails, clai does not re-prompt — update or remove it in `/creds`. Windows elevation still uses native UAC.

## Data sent to providers

Cloud requests send your conversation context and relevant tool results to the model provider you select. For OmniRush's optional metadata upload, see [PROVIDERS.md#omnirush-lifecycle-uploads](../PROVIDERS.md#omnirush-lifecycle-uploads).

Review transcripts and logs before sharing them — automatic redaction cannot detect every custom secret. See [SECURITY.md](../SECURITY.md).
