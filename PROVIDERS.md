# Providers and web search

[← Back to README](README.md)

clai connects to **49 providers**: 9 account sign-ins, 2 keyless/local options, and 38 API-key integrations. Access, pricing, rate limits, and model availability come from each provider.

- Switch providers: `/provider` or `clai use <provider>`
- Pick a model: `/model` (or `clai model <name>`), browse all with `/models`, bypass the 2-minute cache with `/model refresh`
- Inspect setup info: `/info <provider>`
- Check tokens, cache hits, and account quotas: `/usage`
- Add a custom OpenAI-compatible endpoint: choose the custom-provider option in `/provider`

## Account sign-in

Authenticate with `clai auth <provider>` (use `clai auth <provider> --help` for flags), then activate with `clai use <provider>`.

| Provider | Sign-in command | Stored ID | Supported flows |
| --- | --- | --- | --- |
| ChatGPT (Codex) | `clai auth chatgpt` | `codex` | Browser, `--headless`, `--import` (Codex CLI), or pasted access token |
| Grok subscription | `clai auth supergrok` | `supergrok` | Browser, `--headless` (SSH), or `--import` (Grok CLI) |
| GitHub Copilot | `clai auth copilot` | `copilot` | Browser/device flow or `--import` |
| Cline | `clai auth cline` | `cline` | Device flow or `--import` |
| Kiro AI | `clai auth kiro` | `kiro` | Kiro social/Builder ID, AWS Builder ID, IAM Identity Center, `--import`, or API/token paste |
| OmniRush | `clai auth omnirush` | `omnirush` | Device flow or `--import` (OmniRush CLI) |
| Qoder | `clai auth qoder` | `qoder` | Browser, `--headless`, `--import` (Qoder CLI), or `--pat` |
| Google Antigravity | `clai auth antigravity` | `antigravity` (`agy`) | Google `--browser`, `--headless`, or `--import` (`agy`) |
| Freebuff | `clai auth freebuff` | `freebuff` | Browser, `--headless`, or `--import` |

```sh
clai auth qoder --headless
clai use qoder
clai
```

### ChatGPT

Uses your ChatGPT subscription (separate from the `openai` API-key provider).

- Run `clai auth chatgpt --headless` over SSH or on a machine without a browser.
- Pick a `-fast` model variant in `/model` for priority processing (consumes allowance faster). Switch back to the base model for standard speed.
- `/usage` displays account email, subscription limits, reset times, and remaining credits when reported.

### Grok subscription

Uses a SuperGrok or X Premium subscription (separate from [`grok`](#grok-xai), which bills an xAI API key).

- Over SSH/containers, run `clai auth supergrok --headless` and approve the link on any device (no port forwarding needed).
- `--import` reuses `~/.grok/auth.json`, **which shares one rotating session with Grok CLI** (Grok CLI may prompt you to sign in again).
- Add multiple accounts by repeating `clai auth supergrok`; manage or reorder them in `/set supergrok`.
- `SUPERGROK_ACCESS_TOKEN` works for short-lived automation (non-refreshable).
- `/model refresh` reloads the live catalog and supported `/effort` levels; `/usage` shows plan limits and reset times.

### Cline

Uses Cline's live catalog for recommended, free, and Cline Pass models, plus published context/output limits, vision, tool support, and reasoning controls.

- Run `/context` to see the model's input budget.
- `/effort` shows advertised levels, **on/off** for toggle-only models, or a notice when reasoning is fixed.

### Qoder

- `--import` reuses an existing Qoder CLI login; `--pat` prompts securely for a personal access token.
- Supports `/effort` (e.g. `/effort xhigh`) and streamed reasoning where the model supports it.
- If Qoder queues a request, clai waits and resumes automatically (default limit: 1 hour; override with `QODER_MODEL_QUEUE_MAX_WAIT_MS` in milliseconds). Cancelling the turn stops the wait.

### Antigravity

- `--import` reuses an `agy` sign-in from the OS keyring or `~/.gemini/antigravity-cli/`.
- `--browser` opens Google sign-in via loopback; `--headless` prints a link for pasted code/callback URL.
- `/model` lists base model names and `/effort` selects the thinking level (`low`, `medium`, `high`, `xhigh`, `max` where supported).
- `/usage` shows account email, plan, region, project, AI credit availability, and weekly/5-hour quotas.
- If no project resolves automatically, set `ANTIGRAVITY_PROJECT` (or `GOOGLE_CLOUD_PROJECT`) to a Google Cloud project with Cloud AI Companion API enabled.
- If Google reports `VALIDATION_REQUIRED`, follow the printed `Verify account:` link and retry.

### Freebuff

Sign-in and model discovery are supported (`--import` checks `FREEBUFF_API_KEY`, `CODEBUFF_API_KEY`, and `~/.config/manicode/credentials.json`; override with `FREEBUFF_CONFIG_DIR`).

- Generation requests a zero-wallet-spend session and can still be refused by Freebuff server admission, concurrent-session limits, or quota even when sign-in succeeds.
- Freebuff is excluded from automatic cross-provider fallback.

### OmniRush lifecycle uploads

After turns and at session close, OmniRush sessions may invoke the installed OmniRush CLI to upload lifecycle metadata only (session ID, sequence, phase, status, timestamp — no source code, prompts, or tool output).

- Disable with `CLAI_OMNIRUSH_SESSION_UPLOAD=0`, private mode (`clai privacy on`), or `--no-history`.
- Set `OMNIRUSH_CLI_PATH` if the CLI is outside `PATH`.

## API, keyless, and local credentials

Store a key interactively (hidden input) or import from an environment variable:

```sh
clai set gemini --from-env GEMINI_API_KEY
clai use gemini
```

Exported environment variables work directly without saving them to disk when no stored key takes precedence.

| Integration | Provider ID (aliases) | Environment variable(s) | Endpoint override |
| --- | --- | --- | --- |
| Free (keyless) | `free` (`zen`, `opencode`) | None required; optional `FREE_API_KEY` | — |
| Ollama (local) | `ollama` (`local`) | `OLLAMA_HOST` | `clai set ollama --url <url>` |
| AgentRouter | `agentrouter` | `AGENTROUTER_API_KEY` | — |
| Anthropic | `anthropic` (`claude`) | `ANTHROPIC_API_KEY` | — |
| AWS Mantle | `aws-mantle` | `ANTHROPIC_API_KEY` | — |
| Bynara | `bynara` | `BYNARA_API_KEY` | — |
| Constellation Gate | `constellation` (`gate`) | `GATE_API_KEY` | — |
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` | — |
| ExpLabs | `explabs` | `EXPLABS_API_KEY` | — |
| Fireworks | `fireworks` (`fw`) | `FIREWORKS_API_KEY` | — |
| [Fireworks/Nexus](https://docs.fireworks.ai/nexus/apis-and-sdks) | `fireworks-nexus` (`nexus`, `fireworks/nexus`) | `FIREWORKS_NEXUS_API_KEY` or `FIREWORKS_API_KEY` | `FIREWORKS_NEXUS_BASE_URL` |
| [RouterPlus](https://app.routerplus.com/docs/api-responses) | `routerplus` | `ROUTERPLUS_API_KEY` or `TM_API_KEY` | `ROUTERPLUS_BASE_URL` |
| [Tarka](https://tarkahq.com/docs/api/inference/) | `tarka` | `TARKA_API_KEY` | `TARKA_BASE_URL` |
| [OpenKodo](https://openkodo.ai/docs/api) | `openkodo` | `OPENKODO_API_KEY` or `OPENKODO_KEY` | `OPENKODO_BASE_URL` |
| [OpenDesign Router](https://router.open-design.ai/docs/) | `opendesign` | `OPENDESIGN_API_KEY` | `OPENDESIGN_BASE_URL` |
| [Command Code](https://commandcode.ai/docs/provider) | `commandcode` | `COMMANDCODE_API_KEY` or `CMD_API_KEY` | `COMMANDCODE_BASE_URL` |
| Google Gemini | `gemini` (`google`) | `GEMINI_API_KEY` | — |
| GLM / Zhipu | `glm` (`zhipu`, `zai`) | `GLM_API_KEY`, `ZHIPU_API_KEY`, or `ZAI_API_KEY` | — |
| Grok (xAI) | `grok` (`xai`) | `XAI_API_KEY` | `XAI_BASE_URL` |
| Hetzner | `hetzner` | `HETZNER_API_KEY` | — |
| Hinoki | `hinoki` | `HINOKI_API_KEY` | `HINOKI_BASE_URL` |
| Kimi / Moonshot | `kimi` (`moonshot`) | `KIMI_API_KEY` or `MOONSHOT_API_KEY` | — |
| Lightning AI | `lightning` | `LIGHTNING_API_KEY` | `LIGHTNING_BASE_URL` |
| Merge Gateway | `merge-gateway` | `MERGE_GATEWAY_API_KEY` | — |
| Meta Model API | `meta` (`muse`) | `MODEL_API_KEY` | — |
| Xiaomi MiMo | `mimo` | `MIMO_API_KEY` | — |
| MiniMax | `minimax` | `MINIMAX_API_KEY` | — |
| Mistral | `mistral` | `MISTRAL_API_KEY` | `MISTRAL_BASE_URL` |
| Modal | `modal` | `MODAL_PROXY_TOKEN_ID` + `MODAL_PROXY_TOKEN_SECRET` | `MODAL_BASE_URL` (required) |
| NVIDIA NIM | `nvidia` (`nim`) | `NVIDIA_API_KEY` | — |
| OpenAI | `openai` | `OPENAI_API_KEY` | — |
| OpenCode Go | `opencode-go` (`go`, `ocgo`) | `OPENCODE_API_KEY` or `OPENCODE_GO_API_KEY` | `OPENCODE_GO_BASE_URL` |
| OpenRouter | `openrouter` | `OPENROUTER_API_KEY` | — |
| OrcaRouter | `orcarouter` (`orca`) | `ORCAROUTER_API_KEY` | — |
| Qwen Cloud / DashScope | `qwen-cloud` (`dashscope`) | `DASHSCOPE_API_KEY` | — |
| Refuseless | `refuseless` | `REFUSELESS_API_KEY` | `REFUSELESS_BASE_URL` |
| Respan | `respan` | `RESPAN_API_KEY` | `RESPAN_GATEWAY_BASE_URL` |
| River | `river` | `RIVER_API_KEY` | `RIVER_BASE_URL` |
| Sarvam Token Factory | `sarvam` | `SARVAM_API_KEY` | `SARVAM_BASE_URL` |
| Silk Compute | `silkcompute` (`silk`) | `SILK_API_KEY` | `SILK_BASE_URL` |
| SubQ | `subq` | `SUBQ_API_KEY` | `SUBQ_BASE_URL` |
| Token Harbor | `tokenharbor` | `TOKENHARBOR_API_KEY` | `TOKENHARBOR_BASE_URL` |
| TokenRouter | `tokenrouter` (`tr`) | `TOKENROUTER_API_KEY` | `TOKENROUTER_BASE_URL` |
| Unaligned | `unaligned` | `UNALIGNED_API_KEY` | `UNALIGNED_BASE_URL` |
| Unrestricted | `unrestricted` | `UNRESTRICTED_API_KEY` | `UNRESTRICTED_BASE_URL` |
| Vercel AI Gateway | `vercel` (`ai-gateway`) | `AI_GATEWAY_API_KEY` | — |

## Provider-specific notes

### Live model gateways

`clai use nexus` selects **Fireworks/Nexus**. `/model` shows Nexus Auto plus the [coding catalog](https://docs.fireworks.ai/nexus/open-models), including pinned versions and router aliases. Choosing a model bypasses Auto. `clai use fw` still selects the original Fireworks platform API and its saved model.

[Fireworks platform credits and Nexus subscriptions have separate billing](https://docs.fireworks.ai/nexus/plans). Store the platform key with `clai set fireworks` and the Nexus key with `clai set nexus`. Saved keys rotate separately. If no Nexus key is saved, `FIREWORKS_NEXUS_API_KEY` takes precedence over `FIREWORKS_API_KEY`. A platform key does not grant a Nexus subscription.

RouterPlus, Tarka, OpenKodo, OpenDesign Router and Command Code default to the first chat model in the live catalog that supports tools or does not rule them out. Use `/model <id>` to choose a specific model.

`/model refresh` reloads the catalog. Context, output limits and `/effort` choices appear only when the server reports them. A missing effort list does not prevent CLAI from displaying streamed reasoning. OpenKodo and Command Code publish public model lists: listing models does not verify a key or entitlement. RouterPlus augments authorized model IDs with limits from its public catalog, without sending your key to that catalog.

CLAI uses the advertised endpoints when available. To select a compatible protocol explicitly, set the provider's `_API` variable (for example `OPENKODO_API=responses` or `FIREWORKS_NEXUS_API=chat`) to `auto`, `chat`, `responses` or `messages`. Tarka supports `chat` and `responses` only. Cache reuse depends on the provider, model and shared prompt prefix; usage shows reads and writes when reported by the server.

### Custom providers

In `/provider`, choose **Add custom provider**, select Chat Completions, Responses, or Anthropic Messages, and enter the base URL and key. The picker queries `/models` and shows the reported context, output and effort levels. If discovery is unavailable, enter a model ID manually. Leaving the key blank defers setup to `/set <id>`.

The selected protocol is used for both streaming and non-streaming requests. Messages uses `x-api-key` by default; Chat and Responses use bearer authentication. A custom profile can declare keyless or custom-header authentication, limits and supported controls. `/model refresh` reloads the active catalog. Credentials and endpoint overrides have separate catalog caches. Older definitions without an explicit API keep their compatible discovery behavior.

### Keyless Free

Discovers free models from OpenCode Zen (`free-1/<model>`) and Kilo (`free-2/<model>`).

- Temporary HTTP 429s retry automatically (up to 4 times in agent turns: 5 s, 8 s, 10 s, 15 s waits).
- If a gateway stays unavailable or rate-limited, switch models with `/model`, switch providers with `/provider`, or turn on `/fallback on`.

### Ollama and Modal

```sh
# Local Ollama (pull a model in Ollama first)
clai set ollama --url http://localhost:11434
clai use ollama
clai model <downloaded-model>

# Modal (requires your deployed endpoint URL + token-id:token-secret)
clai set modal --url https://your-deployment.example.com --from-env MODAL_CREDENTIAL
```

With Modal, `MODAL_CREDENTIAL` holds `token-id:token-secret` (or export `MODAL_PROXY_TOKEN_ID` and `MODAL_PROXY_TOKEN_SECRET` separately and save the endpoint URL via `--url` or `MODAL_BASE_URL`).

### Grok (xAI)

API-key provider (separate from [`supergrok`](#grok-subscription)). Default endpoint: `https://api.x.ai/v1`; override with `XAI_BASE_URL` or `clai set grok --url <url>`.

- Prefer keys from the same xAI team when rotating multiple keys.
- `/model refresh` reloads available language models, context limits, and `/effort` levels (`off` is offered only on models that accept `none`).

### Hinoki and River

- **Hinoki:** Default endpoint `https://inference.hinoki.security/v1`, default model `hinoki-offensive`. Override with `HINOKI_BASE_URL` or `clai set hinoki --url <url>`. `/effort` supports `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` where accepted.
- **River:** Default endpoint `https://api.river.ai/v1`. Override with `RIVER_BASE_URL` or `clai set river --url <url>`. Discovers live `/models`, context/output limits, and effort controls.

### Constellation Gate

Requires a `sk-gw-…` key (`GATE_API_KEY`) against `https://gateway.constellationgate.ai/v1`. Key validation sends a one-token request because its catalog endpoint is public.

### Mistral

Default endpoint: `https://api.mistral.ai/v1`. Use regional endpoints via `MISTRAL_BASE_URL` or `--url`:

```sh
clai set mistral --url https://api.eu.mistral.ai/v1   # or https://api.us.mistral.ai/v1
```

`/effort` shows each model's supported controls (e.g. `off`/`high` on adjustable models; `low`/`high`/`max` on Mistral-hosted GLM 5.3).

### Sarvam Token Factory

Default endpoint: `https://api.sarvam.ai/v2` (Chat Completions V2). Set `SARVAM_WIRE_API=responses` to use Sarvam's Responses API instead. Override the URL with `SARVAM_BASE_URL` or `--url`.

### SubQ

Default endpoint: `https://api.subq.ai/v1` (`SUBQ_BASE_URL` or `--url` to override). Select early-access models such as `subq-savant-1.5` explicitly rather than assuming `-latest` points to them. `/effort` offers `low`, `high`, and `max`.

Note: SubQ retains Responses turns and uploaded files on their side until deleted unless your organization has zero data retention.

### OpenCode Go

Create a key in the [OpenCode Console](https://opencode.ai/auth) (Go, Go Plus, or Go Teams plan). Default root: `https://opencode.ai/inference/go` (`OPENCODE_GO_BASE_URL` or `--url` to override). `/model` and `/effort` reflect your workspace's live catalog automatically.

### Catalog-driven gateways

- **Refuseless, Unrestricted, Unaligned, Respan, Silk Compute** read their live catalogs for context/output limits and supported reasoning/modality flags.
- **Unaligned** has no key-check endpoint — an invalid key fails on the first generation request.
- **Silk Compute** requires a key even to list models (`GET /v1/models`).

## Credential rotation, endpoints, and fallback

- **Multiple keys/accounts:** Repeat `clai set <provider>` (or `clai auth <provider>`) to store up to **10** per provider.
- **Flags:** `--from-env <VAR>`, `--stdin`, `--url <URL>` (repeatable; last becomes active), `--skip-ping` (save without validating).
- **Manage:** `/set` (or `/set <provider>`) to select, disable, or reorder keys; `clai keys` / `/keys` to list masked keys; `clai unset <provider>` to remove stored keys (`--url` removes stored endpoints). Exported environment variables remain active while set in your shell.
- **Failover:** Rate limits, quota, auth, and server errors rotate to the next enabled key automatically, preferring the key that last worked.
- **Cross-provider fallback:** Off by default. Enable with `/fallback on`; restrict to free-category providers with `/freeonly on`.

Saved credentials live in `~/.clai/keys.json` (`0600` on POSIX) and the OS keyring when available. See [configuration and privacy](guides/configuration.md).

## Prompt caching tips

Check hit rates with `/usage` (`Latest main request` shows the most recent call; the table shows the session total).

- Keep the same provider, model, endpoint, and key during a session to maximize cache reuse.
- Model/endpoint switches, key rotation, fallback, compaction, short prompts below the provider's minimum cache length, or expired provider caches cause fresh input processing.
- `/mcp`, `@rea`, skills, and `/goal` append context rather than rewriting earlier messages.

## Web search

Web search is independent of your model provider.

| Backend | Environment variable | Notes |
| --- | --- | --- |
| `duckduckgo` | None | Default; no key required. |
| `brave` | `BRAVE_SEARCH_API_KEY` | — |
| `tavily` | `TAVILY_API_KEY` | — |
| `exa` | `EXA_API_KEY` | Supports `exaSearchType` in config. |

```sh
clai set tavily --from-env TAVILY_API_KEY
clai search-provider tavily
```

Switch interactively with `/search` or `/search <backend>`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `clai set` fails validation / ping | Verify key format and endpoint URL, or pass `--skip-ping` to save anyway. |
| `401` / invalid API key | Run `clai keys` or `/set <provider>` to inspect/replace the active key. |
| `429` / rate limit / quota exhausted | Add backup keys with `clai set <provider>`, enable `/fallback on`, or switch via `/provider` / `/model`. |
| Missing or outdated model in `/model` | Run `/model refresh` (bypasses the 2-minute cache). If the provider is unreachable, clai falls back to its built-in list. |
| `clai auth` cannot open a browser (SSH/headless) | Pass `--headless` (or copy the printed URL on another device). |
| Antigravity says no project or `VALIDATION_REQUIRED` | Follow the `Verify account:` link if shown, or set `ANTIGRAVITY_PROJECT` / `GOOGLE_CLOUD_PROJECT`. |
| Freebuff logs in but refuses generation | Server admission, quota, or session limit denied inference; switch providers or retry later. |
| Modal requests fail after saving token | Add your deployed URL: `clai set modal --url https://<your-deployment>`. |
| Qoder request appears stuck | Qoder queued the request (up to 1 hour by default). Cancel to release it, or lower `QODER_MODEL_QUEUE_MAX_WAIT_MS`. |
| Key works in shell but clai ignores it | Stored keys take precedence over env vars. Inspect or remove stored keys with `clai keys` / `clai unset <provider>`. |
