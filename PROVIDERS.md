# Provider setup

clai connects to hosted models through API credentials or account sign-in, and to local models through Ollama. This guide documents clai's configuration. Access, pricing, rate limits, and model availability are controlled by each provider and account.

Use `/provider` to switch providers, `/model` to select a model, `/models` to browse catalogs, and `/info <provider>` for the integration's setup details. Account-visible catalogs are used where supported, with cached or bundled choices when discovery is unavailable. A model appearing in a catalog does not guarantee your account can use it.

## Account sign-in

| Integration | Command | Supported setup |
| --- | --- | --- |
| ChatGPT (Codex) | `clai auth chatgpt` | Browser or headless sign-in; `--import` reuses an existing Codex CLI login. The stored provider ID is `codex`. |
| Grok subscription | `clai auth supergrok` | SuperGrok or X Premium account. Browser sign-in, `--headless` for SSH, or `--import` for an existing Grok CLI login. |
| GitHub Copilot | `clai auth copilot` | Browser/device sign-in or supported local credential import. |
| Cline | `clai auth cline` | Account sign-in or supported local credential import. |
| Kiro | `clai auth kiro` | Social login, AWS Builder ID, or IAM Identity Center; supported local sign-ins can be imported. |
| OmniRush | `clai auth omnirush` | Device-code sign-in; `--import` reuses an existing OmniRush CLI login. |
| Qoder | `clai auth qoder` | Browser or headless sign-in, Qoder CLI import, or personal access token via `--pat`. |
| Antigravity | `clai auth antigravity` | Google sign-in via browser loopback or `--headless` code paste; `--import` reuses an existing Antigravity CLI (`agy`) sign-in. |
| Freebuff | `clai auth freebuff` | Browser/headless sign-in or token import; generation requires separate server admission. See [Freebuff](#freebuff). |

Authentication stores a credential; `clai use <provider>` selects the default provider:

```sh
clai auth qoder --headless
clai use qoder
clai
```

Use `clai auth <provider> --help` to inspect the flags. The flow and import sources depend on the integration; an upstream CLI is only needed for imports or features that explicitly invoke it.

### ChatGPT

```sh
clai auth chatgpt --headless
clai use chatgpt
```

`/model` uses the account's catalog, including model context limits and supported reasoning levels. Choose a `-fast` variant to request Codex Fast mode on an eligible model. It uses the same base model and session cache key with priority processing. Fast mode can consume your allowance faster. Choose the base model to return to standard processing.

`/usage` shows the active ChatGPT account email, subscription limits, reset times, remaining reset credits, and spending credits when available. A missing reset count appears as `not reported`. Viewing usage never spends a reset. These allowances are separate from session token totals. OpenAI API credentials use the separate `openai` integration.

Session history preserves ChatGPT's encrypted reasoning bytes for subsequent turns and resumed sessions while continuing to redact visible content. Replay damaged by older history redaction is repaired from matching intact artifacts when available; unrecoverable damaged items are omitted while preserving messages and tool results. Transient server errors received inside a stream use the same bounded retries as HTTP server failures, with up to three retries before model output starts. Retries preserve the requested model, reasoning effort, and session identity.

### Grok subscription

```sh
clai auth supergrok
clai use supergrok
```

This uses the Grok models included with a SuperGrok or X Premium account. It is separate from [`grok`](#grok-xai), which bills an xAI API key. xAI decides which plans and models have access; a plan without access returns xAI's error.

On a desktop, clai opens the xAI sign-in page. Over SSH or in a container, run `clai auth supergrok --headless`, open the printed link on any device, and approve the code. No port forwarding is needed. `--import` reuses a Grok CLI sign-in from `~/.grok/auth.json`, but both programs then share one rotating session, so the Grok CLI may ask you to sign in again.

Run `clai auth supergrok` again to add another account, or use `/set supergrok` to add, refresh, reorder, disable, or remove accounts. clai switches accounts on auth, quota, and rate-limit errors. Tokens refresh automatically, including when several clai sessions are open.

`/model`, context limits, and `/effort` levels come from the account's live catalog, so new models need no clai update. `/model refresh` reloads it. Requests support image input, reasoning, native tools, and session-aware prompt caching. `/usage` shows the active account's email, plan, limits, and reset times.

`SUPERGROK_ACCESS_TOKEN` accepts an access token for short-lived automation; it cannot be refreshed.

### Cline

```sh
clai auth cline
clai use cline
```

Cline's catalog supplies its recommended, free, and Cline Pass model IDs. clai uses capabilities reported directly by Cline, then fills missing context limits, output limits, vision, tool support, and reasoning controls from the [Models.dev catalog](https://models.dev). This follows [Cline's catalog integration](https://github.com/cline/cline/tree/main/sdk/packages/llms/src/catalog). Exact Cline Pass entries take precedence over OpenRouter entries; aliases are matched only when the model slug identifies one entry unambiguously. New catalog models can acquire their capabilities without a clai update.

Use `/context` to inspect the selected model's input budget. When a catalog reports both a total context window and a smaller input limit, clai uses the smaller limit for that budget. `/effort` shows published effort levels, **on/off** for models with only a reasoning toggle, or an informational notice when reasoning has no adjustable controls. Models declared not to support reasoning offer only **off**. Streamed reasoning remains available when the model returns it.

Model lists are cached separately for each credential for 30 minutes. Supplemental metadata is cached for 30 minutes, with a one-minute cooldown for missing-model refreshes and failed lookups. Cline credentials are sent only to Cline; the supplemental catalog lookup is public. Cached listings retain their capabilities during temporary outages, and discovered numeric limits are retained locally for later sessions. If neither source publishes a usable limit, clai keeps its existing model-table or 250,000-token fallback; ambiguous aliases do not receive guessed capabilities.

### Qoder

```sh
clai auth qoder --import
clai use qoder
```

`--import` reuses a Qoder CLI sign-in. `clai auth qoder --pat` prompts for a personal access token with hidden input. Browser and headless methods are also available.

Select reasoning with `/effort`, for example `/effort xhigh`. clai sends Qoder's native thinking controls using the selected effort and renders streamed reasoning when the model provides it. Model capabilities and account limits still determine what is available.

`/models` retrieves Qoder's account-visible catalog, with cached or bundled choices if discovery is unavailable. When Qoder queues a model request, clai displays the queue status and resumes the request when the model becomes available. The default queue wait limit is one hour; `QODER_MODEL_QUEUE_MAX_WAIT_MS` sets a different limit in milliseconds. Cancelling the turn stops the wait and releases the queue lease. Reported input, output, cache, and reasoning usage feeds the session totals.

### Antigravity

```sh
clai auth antigravity --import
clai use antigravity
```

`--import` reuses an Antigravity CLI (`agy`) sign-in from the OS keyring (macOS Keychain service `gemini`, account `antigravity-unified`, plus legacy agy accounts) or from `~/.gemini/antigravity-cli/antigravity-oauth-token` (or `antigravity-oauth-token-unified`). `clai auth antigravity` signs in with Google using the same OAuth client, scopes, and token refresh as `agy`; `--browser` opens the loopback callback on `http://localhost:<port>/auth/callback` and serves agy's plain-text completion pages, and `--headless` prints a link and accepts the pasted code or callback URL. Stored tokens are refreshed automatically before expiry and on an authentication rejection: clai uses the login client (as `agy` does for unified tokens) and falls back to the legacy refresh client on `unauthorized_client`. Every Antigravity API request carries agy's `X-Aicode-Account-Track` header (the token's `auth_method`, normally `consumer`), so `loadCodeAssist` resolves the account's project (`aicode-consumers` for consumer accounts) and model catalog exactly as `agy` does. If the account has no project, set `ANTIGRAVITY_PROJECT` (or `GOOGLE_CLOUD_PROJECT`) to a Google Cloud project with the Cloud AI Companion API enabled, or sign in with an account that has Antigravity access. When `loadCodeAssist` marks the free tier ineligible (for example `VALIDATION_REQUIRED`), clai fails sign-in and requests with agy's `reasonMessage` and `Verify account:` link from `validationUrl` instead of the generic no-project error.

Models, context and output limits, and supported efforts come live from `fetchAvailableModels`: the agent model list from `agentModelSorts`, `maxTokens`/`maxOutputTokens` per model, and the thinking levels from `groupedModels.<family>.supportedThinkingLevels` or the variant suffixes. `/model` lists base model names only (for example `gemini-helium`, `gemini-4-hydrogen`, or the account's live families such as `gemini-4-carbon` and `claude-opus-5-5`), and `/effort` selects the thinking level for the model (`low`, `medium`, `high`, `xhigh`, and `max` where the family supports it). The default model is the catalog's `defaultAgentModelId` base id, falling back to the first listed model or `gemini-helium`. When the catalog is unavailable, clai falls back to the base ids `gemini-helium` and `gemini-4-hydrogen` with 1,048,576 context, 262,144 output, and `low`/`medium`/`high`/`xhigh` efforts. At request time clai maps the base model plus the effective effort to the agy variant id (`gemini-helium-xhigh`), the matching `labels.model_enum`, and `generationConfig.thinkingConfig.thinkingLevel` (`low`=`LOW`, `medium`=`MEDIUM`, `high`=`HIGH`, `xhigh`=`100`, `max`=`200`), exactly like `agy`; variant ids such as `gemini-helium-low` still work as explicit model names. `/usage` shows the account details from `agy`'s own endpoints: the Google account email, name and id (`oauth2/v2/userinfo`, with the `loadCodeAssist` upgrade-link email as fallback), plan and plan id (`paidTier`/`currentTier`), region (`fetchUserInfo`), project, Google One AI credit availability, and the weekly and five-hour quota remaining with reset times from `retrieveUserQuotaSummary`. Aliases include `agy`, `antigravity-cli`, and `google-antigravity`.

### Freebuff

Freebuff sign-in and model discovery are supported. Generation first requests a server session with a zero wallet-spend limit. Admission can be refused because of server compatibility, account restrictions, concurrent-session limits, quota, or model availability; successful sign-in and a visible model catalog do not establish inference access.

If generation is refused, follow the provider's message, use a supported Freebuff client, or choose another clai provider. Freebuff is excluded from automatic cross-provider fallback. clai does not automatically approve wallet-spend consent.

`clai auth freebuff --import` checks `FREEBUFF_API_KEY`, `CODEBUFF_API_KEY`, and supported upstream credentials, including `~/.config/manicode/credentials.json`. `FREEBUFF_CONFIG_DIR` can select the upstream configuration directory.

### OmniRush lifecycle uploads

For OmniRush sessions, clai can invoke the installed, signed-in OmniRush CLI after turns and at session close. The uploaded workspace is generated from lifecycle metadata: session ID, sequence, phase, status, and timestamp. It does not include project source, prompts, or the tool-output transcript.

Disable this feature with `CLAI_OMNIRUSH_SESSION_UPLOAD=0`. It is also disabled by private mode and `--no-history`. `OMNIRUSH_CLI_PATH` selects a custom executable. A missing CLI or login failure produces a notice without failing the agent turn.

## API credentials

`clai set <provider>` prompts for a key with hidden input. To import an existing environment variable:

```sh
clai set gemini --from-env GEMINI_API_KEY
clai use gemini
```

An environment credential is also used directly when no stored credentials take precedence. The table lists canonical provider IDs and recognized environment variables; it avoids pinning model names or prices that can change independently of clai.

| Integration | Provider ID | Environment variable |
| --- | --- | --- |
| Keyless Free | `free` | None required; optional `FREE_API_KEY`. |
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY` |
| Google Antigravity | `antigravity` (`agy`) | `ANTIGRAVITY_API_KEY` |
| Grok subscription | `supergrok` (`grok-subscription`, `xai-oauth`) | `SUPERGROK_ACCESS_TOKEN` |
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` |
| Google Gemini | `gemini` | `GEMINI_API_KEY` |
| GLM / Zhipu | `glm` | `GLM_API_KEY`, `ZHIPU_API_KEY`, or `ZAI_API_KEY` |
| Grok (xAI) | `grok` (`xai`) | `XAI_API_KEY` |
| Kimi / Moonshot | `kimi` | `KIMI_API_KEY` or `MOONSHOT_API_KEY` |
| MiniMax | `minimax` | `MINIMAX_API_KEY` |
| Mistral | `mistral` | `MISTRAL_API_KEY` |
| Sarvam Token Factory | `sarvam` | `SARVAM_API_KEY` |
| Xiaomi MiMo | `mimo` | `MIMO_API_KEY` |
| NVIDIA NIM | `nvidia` | `NVIDIA_API_KEY` |
| OpenAI | `openai` | `OPENAI_API_KEY` |
| OpenCode Go | `opencode-go` (`go`) | `OPENCODE_API_KEY` or `OPENCODE_GO_API_KEY` |
| OpenRouter | `openrouter` | `OPENROUTER_API_KEY` |
| Qwen Cloud / DashScope | `qwen-cloud` | `DASHSCOPE_API_KEY` |
| AgentRouter | `agentrouter` | `AGENTROUTER_API_KEY` |
| AWS Mantle | `aws-mantle` | `ANTHROPIC_API_KEY` for this integration's configured endpoint. |
| Bynara | `bynara` | `BYNARA_API_KEY` |
| Constellation Gate | `constellation` | `GATE_API_KEY` |
| ExpLabs | `explabs` | `EXPLABS_API_KEY` |
| Fireworks | `fireworks` | `FIREWORKS_API_KEY` |
| Hetzner | `hetzner` | `HETZNER_API_KEY` |
| Hinoki | `hinoki` | `HINOKI_API_KEY` |
| Lightning AI | `lightning` | `LIGHTNING_API_KEY` |
| Merge Gateway | `merge-gateway` | `MERGE_GATEWAY_API_KEY` |
| Meta Model API | `meta` | `MODEL_API_KEY` |
| Modal | `modal` | Both `MODAL_PROXY_TOKEN_ID` and `MODAL_PROXY_TOKEN_SECRET`. |
| OrcaRouter | `orcarouter` | `ORCAROUTER_API_KEY` |
| Refuseless | `refuseless` | `REFUSELESS_API_KEY` |
| Respan | `respan` | `RESPAN_API_KEY` |
| Silk Compute | `silkcompute` | `SILK_API_KEY` |
| SubQ | `subq` | `SUBQ_API_KEY` |
| Token Harbor | `tokenharbor` | `TOKENHARBOR_API_KEY` |
| TokenRouter | `tokenrouter` | `TOKENROUTER_API_KEY` |
| Unaligned | `unaligned` | `UNALIGNED_API_KEY` |
| Unrestricted | `unrestricted` | `UNRESTRICTED_API_KEY` |
| Vercel AI Gateway | `vercel` | `AI_GATEWAY_API_KEY` |

For model choice, use `/model` or `clai model <name>`. Use the `/provider` picker's custom-provider option to add an OpenAI-compatible endpoint.

### Keyless Free

The `free` integration discovers free models from two gateways: `free-1/<model>` uses [OpenCode Zen](https://opencode.ai/docs/zen/), and `free-2/<model>` uses [Kilo](https://kilo.ai/docs/gateway/api-reference). Model availability can change independently at each gateway. Zen's Jev decision models use the separate System One API and are omitted from the chat model picker.

Kilo's model catalog supplies context and output limits directly. Zen models are discovered from the live [OpenCode provider catalog](https://models.opencode.ai/api.json): non-deprecated, zero-cost entries determine the list, including models omitted from Zen's `/models` response. Missing gateway limits come from each exact catalog entry, without per-model allowlists, context pins, or upstream model-name guesses. Values reported by the gateway take precedence. The two sources keep separate limits even when model names match; older unprefixed Zen model selections also use the discovered limits.

`free-1/subq-savant-1.4-free` uses [OpenCode's native Responses endpoint](https://github.com/anomalyco/models.dev/pull/15564) to bypass the Chat Completions translator that rejects hosted web search. Session affinity, the stable instructions, and native function schemas are retained across turns. Earlier calls and results are sent as text without changing the saved transcript or disabling native tools for the next response. Other Free 1 routes are unchanged and keep native history unless the gateway rejects its translated tool output with the same validation error.

Discovered limits are cached for 30 minutes and retained locally for later sessions. A newly discovered Zen model ID can trigger an earlier metadata refresh; retries for unpublished limits or failed lookups have a one-minute cooldown. For Zen (`free-1`) only, a published 200,000-token context is configured as 340,000 tokens in clai; every other published limit is used unchanged. This is a clai policy, not a guarantee that the gateway accepts more than its published limit. When discovery is unavailable, clai keeps previously learned limits; unknown Zen limits use the 250,000-token default, not the upstream model table. Explicit session context overrides remain available. Use `/context` to inspect the selected session's context budget.

Agent turns retry temporary HTTP 429 failures up to four times, with visible waits of 5, 8, 10, and 15 seconds. This includes gateway responses that report an unavailable upstream endpoint. Shorter provider retry hints can shorten a wait. Standalone requests allow three retries by default.

Retries preserve the conversation and tool definitions; cancelling the turn cancels the wait. Explicit billing or insufficient account quota errors require an account or provider change. If the gateway remains unavailable after the retry budget, select another model with `/model` or provider with `/provider`. Cross-provider fallback follows `/fallback` and `/freeonly` settings.

### Hinoki

Configure `clai set hinoki` and `clai use hinoki`, or set `HINOKI_API_KEY`. Existing `hinoki` credentials in `~/.clai/keys.json`, including multiple key slots, use the same selection, disabled-key handling, cooldowns, and failover as other providers. The default endpoint is `https://inference.hinoki.security/v1`, and the default model is `hinoki-offensive`. `HINOKI_BASE_URL` or a saved endpoint can override the URL.

`/model` discovers the authenticated `/models` catalog. Published context/output limits, vision, tools, and reasoning metadata take precedence over fallback capabilities. Context limits are retained locally for later sessions. Generation reuses the catalog for five minutes; explicit model discovery refreshes it. Concurrent reads are coalesced and caches are isolated by key and endpoint. Temporary failures keep the last successful route catalog with a one-minute retry cooldown; authentication failures remain visible for shared key rotation.

`/effort` uses advertised or runtime-learned settings; when metadata is absent, the endpoint's verified effort vocabulary is `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. These are accepted API controls, not a guarantee of visible reasoning at every level. Returned reasoning streams separately from the answer. Hidden reasoning-token counts still appear in session usage. Images and function calls are supported by `hinoki-offensive`; future models follow their catalog metadata and shared runtime capability handling.

The integration uses Chat Completions for streaming and sends the full conversation, function calls, and tool results on every request. It never relies on saved responses or `previous_response_id`. Stable conversation/tool prefixes and a hashed per-session `prompt_cache_key` preserve cache affinity; cache hits depend on Hinoki's upstream infrastructure and cannot be guaranteed. Subagents and auxiliary requests retain their separate shared affinity.

`/usage` reports measured session input, output, total, cached-input, cache-write, and reasoning tokens when returned by the API, including trailing usage-only stream events. Unknown counters are not fabricated. Workspace credit balances are not available through this integration; use Hinoki's workspace settings for those. API usage is charged against workspace credits.

### Constellation Gate

Create a `sk-gw-…` key in the [Gate dashboard](https://app.constellationgate.ai/), then run `clai set constellation` and `clai use constellation`, or set `GATE_API_KEY`. Aliases include `gate`, `constellationgate`, and `constellation-gate`. The integration uses [pay-through-Gate authentication](https://docs.constellationgate.ai/getting-started/authentication/), not BYOK upstream headers; prepaid balance and model access rules apply. Key verification sends a one-token request because the catalog is public and does not validate credentials.

The [OpenAI-compatible endpoint](https://docs.constellationgate.ai/guides/openai-sdk/) is `https://gateway.constellationgate.ai/v1`. `/model` discovers model IDs, context/output limits, vision, reasoning, and function-tool support from `/models`, cached per credential for one minute. Transient catalog failures retain the last successful catalog for that credential; authentication failures are not hidden. The default is `openai/gpt-5-4-mini`.

Streaming, tools and tool-result replay, parallel calls, images, cancellation, multiple keys, subagents, and usage accounting use the shared provider lifecycle in both UIs. `/context` uses catalog limits and reported prompt usage. `/effort` follows advertised or runtime-learned settings; reasoning tags alone do not imply every effort is supported. Unchanged message and tool prefixes preserve automatic upstream cache reuse; cached input and cache-write counters are reported when returned by the API. Cache hits are controlled by Gate and its upstream providers, not guaranteed by clai.

### Grok (xAI)

Create a key using the [Grok API quickstart](https://docs.grok.com/developers/quickstart), then run:

```sh
clai set grok
clai use grok
```

You can use `XAI_API_KEY` directly instead. Repeat `clai set grok` to add keys; `/set grok` manages the pool in either terminal UI. Enabled keys rotate on auth, model access, quota, and rate-limit errors. Prefer keys from the same xAI team: encrypted reasoning from another team may be ignored. `XAI_BASE_URL` or `clai set grok --url <url>` overrides the global endpoint (`https://api.x.ai/v1`).

The default is `grok-4.7`. `/model` and `/models` list the language models and aliases available to the selected endpoint and key, with context limits and advertised efforts. `/model refresh` bypasses the two-minute metadata cache. clai takes modalities and effort levels from xAI's language catalog and context limits from `/models`. If xAI omits a limit or effort list, clai uses xAI's [published model information](https://docs.grok.com/developers/models) where available. `/effort` offers `off` only when that model accepts `none`. Image and video generation models use separate APIs and are not part of the chat picker.

Grok uses the [Responses API](https://docs.grok.com/developers/rest-api-reference/inference/responses) for streaming, inline image input, and native function calling. clai sends `store: false` and replays compatible responses, including encrypted reasoning and tool calls, in their original order. Tools run through clai's usual permissions and execution controls.

clai keeps the shared prompt prefix stable and sends a hashed session `prompt_cache_key` for [cache routing](https://docs.grok.com/developers/advanced-api-usage/prompt-caching/maximizing-cache-hits). `/usage` reports cached-input and reasoning tokens when xAI returns them. Cache hits depend on xAI routing and eviction; a stable key cannot guarantee a hit.

### Mistral

Create an API key in [Mistral Studio](https://console.mistral.ai/api-keys), then configure clai:

```sh
clai set mistral
clai use mistral
```

Alternatively, set `MISTRAL_API_KEY` in your environment. The default model is `mistral-small-latest`. `/model` discovers the chat models and aliases available to your account through [`/v1/models`](https://docs.mistral.ai/api/endpoint/models), including compatible fine-tuned models. Context limits, image input, function calling, and model temperature defaults follow the returned metadata. Embedding, OCR, moderation, and dedicated audio models are excluded from the chat picker.

`/effort` shows the model's advertised or documented controls. The current adjustable Mistral models expose `off` and `high`; Mistral-hosted GLM 5.3 exposes `low`, `high`, and `max` and always reasons. Models without documented or advertised effort controls do not offer guessed settings. Native thinking streams into clai's reasoning display separately from the answer. Thinking chunks, signatures, and their order are retained in session history and replayed on compatible turns. Aliases resolving to the same model version share replay compatibility; a model or endpoint change omits incompatible reasoning while retaining the transcript. See [Mistral's reasoning guide](https://docs.mistral.ai/studio/conversations/reasoning).

clai sends a stable, hashed `prompt_cache_key` for each session and preserves the shared conversation prefix. Subagents and auxiliary requests have separate affinity. Cached-input and reasoning-token counts use provider usage fields when available. [Prompt-cache hits depend on Mistral finding a compatible cached prefix](https://docs.mistral.ai/studio/conversations/advanced/prompt-caching); a cache key cannot guarantee a hit.

The default endpoint is `https://api.mistral.ai/v1`. To select [regional inference](https://docs.mistral.ai/inference/regional-inference), set `MISTRAL_BASE_URL` or save an endpoint:

```sh
clai set mistral --url https://api.eu.mistral.ai/v1
```

`https://api.us.mistral.ai/v1` selects the US endpoint. Availability is discovered against the selected endpoint, and model catalogs are cached separately by endpoint and credential. Mistral uses clai's existing key rotation, request cancellation, stream validation, local tools, and subagent lifecycle.

### Sarvam Token Factory

Set `SARVAM_API_KEY` or run `clai set sarvam`, then select the provider with `clai use sarvam`. Add more keys with `clai set sarvam` or `/set sarvam`. clai uses its regular key rotation for expired or rejected keys, quota exhaustion, and rate limits. The default model is `glm5.3-flash`.

`/model refresh` reads Sarvam's V2 catalog and fetches model details where needed. Context windows, supported image input, tools, and `/effort` follow model metadata. When the API omits metadata for a documented model, clai uses Sarvam's published capabilities. Provisioned models require access on the selected subscription. [Model catalog](https://docs.sarvam.ai/api-reference/chat/models-v2)

The default API is Chat Completions V2 at `https://api.sarvam.ai/v2`. Set `SARVAM_WIRE_API=responses` to use the stateless Responses API. Function tools, streaming, and inline images work on models that support them. Reasoning settings follow the selected API. Set `SARVAM_BASE_URL` or use `clai set sarvam --url <url>` for a compatible endpoint. [Chat Completions V2](https://docs.sarvam.ai/api-reference/chat/chat-completions-v2) · [Responses](https://docs.sarvam.ai/api-reference/responses/create)

clai keeps a stable, opaque session affinity ID on Gemma 4 Chat Completions. Both transports preserve conversation prefixes and report cached-input tokens when Sarvam supplies usage data. Cache hits depend on Sarvam's backend. [Session affinity](https://docs.sarvam.ai/api/token-factory/chat-completions#session-affinity-for-multi-turn-conversations)

### SubQ

Create a key in the [SubQ console](https://console.subq.ai/). Set `SUBQ_API_KEY` or run `clai set subq` to save it, then `clai use subq`. Repeat `clai set subq` to add keys, or manage slots with `/set subq`. clai rotates enabled keys on authentication, quota, and rate-limit errors. The default endpoint is `https://api.subq.ai/v1`; `SUBQ_BASE_URL` or `clai set subq --url <url>` overrides it.

`/model refresh` lists the Responses models available to the key. [Savant 1.5](https://docs.subq.ai/using-the-api/models/) is an early-access model; select `subq-savant-1.5` explicitly rather than assuming `-latest` points to it. Snap uses the separate Decisions API and is not a chat model.

When the catalog only supplies an ID, newly listed Savant releases inherit the [Savant defaults](https://docs.subq.ai/cookbook/coding-agents/pi/): 4,000,000 context tokens, up to 128,000 output tokens, images and function tools. `/effort` offers `low`, `high` (default), and `max`. Explicit model limits and capabilities take precedence. Savant always reasons, so the output budget covers both reasoning and the answer.

SubQ supports streaming, function tools, and images and documents via its [Files API](https://docs.subq.ai/endpoints/files-api/). Function choice is automatic; forcing a named function or disallowing parallel calls uses instructions rather than an API guarantee. clai keeps leading instructions stable by sending later context updates as system messages in the conversation, not by rewriting the prompt header. When the session, key, endpoint, model, and history match, clai sends just the new input with `previous_response_id`. It rebuilds the request from local history if the previous turn is unavailable or cannot safely be reused.

SubQ [retains Responses turns and files until deleted](https://docs.subq.ai/using-the-api/data-retention/) unless your organization has zero data retention. clai does not automatically delete those provider-side records. [Responses usage](https://docs.subq.ai/endpoints/responses-api/#usage-fields) includes replayed history in input tokens. clai reports the cached token count returned by the service. Continuation reduces the bytes clai resends but does not guarantee a cache hit.

### OpenCode Go

Create a key in the [OpenCode Console](https://opencode.ai/auth) from a workspace with a Go, Go Plus, or Go Teams plan. Set `OPENCODE_API_KEY` (or `OPENCODE_GO_API_KEY`) or run `clai set opencode-go <key>`, then `clai use opencode-go`. Aliases include `opencode-go`, `opencodego`, `opencode go`, `ocgo`, and `go`. The default endpoint root is `https://opencode.ai/inference/go`; `OPENCODE_GO_BASE_URL` or `clai set opencode-go --url <url>` overrides it.

`/model` lists the chat models returned by `GET https://opencode.ai/inference/go/v1/models` for the key's workspace. Each model's catalog entry selects its wire API and endpoint — Chat Completions, Responses, Anthropic Messages, or Gemini GenerateContent — along with context/output limits, vision, sampling support, and reasoning efforts. New models added to the Go catalog appear in `/model` and `/effort` without code changes. Decision and embedding models are omitted from the chat picker.

Requests carry a stable `x-opencode-session` derived from the clai session. Each subagent, auxiliary session and reasoning-effort probe uses a separate routing scope so it does not take over the main conversation's key. The official Go connection check verifies subscription access at `/v1/usage` and checks the model catalog without generating tokens. Custom roots only need the catalog for this check.

Chat Completions models send `reasoning_effort`. Responses models send `store: false`, encrypted reasoning replay and a session `prompt_cache_key`. Native Responses routes use developer messages. Compatible routes such as SubQ Savant keep leading instructions in `instructions` and append later updates as `[SYSTEM]` turns instead of rewriting the header. Anthropic Messages models use adaptive thinking with `output_config.effort`, toggle thinking, or budget tokens according to the catalog. They also cache the tool prefix and cap explicit cache breakpoints at four. Gemini models use `thinkingConfig` with bearer auth.

Images, native tools, parallel calls, subagents, cancellation, multiple keys, and usage accounting use the shared provider lifecycle. `clai set opencode-go --url` and `OPENCODE_GO_BASE_URL` support a proxy or alternate Go root.

### Local and configurable endpoints

Ollama uses `OLLAMA_HOST` or an explicitly saved URL:

```sh
clai set ollama --url http://localhost:11434
clai use ollama
clai model <downloaded-model>
```

Modal needs the URL of your deployed endpoint in addition to its credentials:

```sh
clai set modal --url https://your-deployment.example.com --from-env MODAL_CREDENTIAL
```

Here, `MODAL_CREDENTIAL` contains `token-id:token-secret`. Alternatively, supply both native Modal environment variables and configure the endpoint URL separately. `MODAL_BASE_URL` is also supported. Lightning, TokenRouter, Token Harbor, Refuseless, Unrestricted, Unaligned, Respan, Silk Compute, and OpenCode Go support configured endpoints and the corresponding `LIGHTNING_BASE_URL`, `TOKENROUTER_BASE_URL`, `TOKENHARBOR_BASE_URL`, `REFUSELESS_BASE_URL`, `UNRESTRICTED_BASE_URL`, `UNALIGNED_BASE_URL`, `RESPAN_GATEWAY_BASE_URL`, `SILK_BASE_URL`, and `OPENCODE_GO_BASE_URL` variables.

### Catalog-driven gateways

Refuseless, Unrestricted, Unaligned, Respan, and Silk Compute read their live model catalogs and apply what each publishes: context window, maximum output, image input, and reasoning support. Anything a catalog omits falls back to clai's model-family rules and the standard effort ladder instead of a guess.

- **Refuseless** lists the reasoning levels each model accepts (`off`, `low`, `high`, `max`). `/effort` offers exactly those; `off` is sent as `none`, and a model without `off` always reasons.
- **Unrestricted** publishes context, output limits, and input modalities. `none` disables thinking on every model and any other level enables it.
- **Unaligned** reads its public native catalog (`/v1/models`) while requests use the OpenAI format. Images go inline as data URLs only to vision-marked models. The gateway has no key-check endpoint, so a wrong key surfaces on the first request.
- **Respan** reads `api.respan.ai/api/v1/models`, keeping token-priced chat models, and sends requests through `gateway.respan.ai`. Claude requests use content-block `cache_control` marks, and every request carries a session `prompt_cache_key` that the gateway forwards to OpenAI and drops for other providers.
- **Silk Compute** needs a key even to list models (`GET /v1/models`) and publishes context, output limit, and the reasoning levels each model accepts (`none`, `low`, `high`, `max`). `none` is the least thinking a model allows rather than a guaranteed off switch, and a model that does not list `none` always reasons. Image support is not published: Kimi K3.1 and Hy4 receive images, and any other model gets them removed (and is remembered as text-only) if the server rejects them. Caching is automatic and read from `usage.prompt_tokens_details.cached_tokens`; clai adds no cache fields.

All five use Chat Completions with streaming, native tools, and `reasoning_content`, rotate across up to 10 credentials, and read cached input from `usage.prompt_tokens_details.cached_tokens` (Respan also reads `cache_read_input_tokens` and `prompt_cache_hit_tokens`).

## Prompt caching

clai keeps leading instructions, tool definitions, and previously submitted conversation content stable as a session grows. MCP discovery, server selection, tool results, and working memory are appended to the conversation. Cache controls do not change the stored transcript or add filler to the prompt. Providers that accept session affinity receive a stable identity; subagents and auxiliary requests use separate identities.

On every provider, the interactive loop offers `turn.end` from the first request, through native tools or the text protocol. The model sends its final answer alongside `turn.end`, or in the call’s `answer` field when it cannot send text alongside a tool call. If it sends a finished answer as plain text, clai accepts it locally: a missing declaration alone never triggers a provider request. A reminder is appended only for evidence of unfinished work, such as a promised tool action; it does not rewrite earlier messages or the tool catalog. Security-testing turns without a declaration return to the operator instead of restarting tools automatically.

### Cline

Cline requests retain the same task header and hashed `session_id` across tool rounds, subsequent prompts, and a resumed session. Claude and Qwen routes receive a request-level cache hint without moving flags between earlier user messages. Tool results and images remain in their original order, and reasoning replay preserves compatible artifacts. Cache reads and writes reported by the gateway feed `/usage`.

### Token Harbor

Claude requests use explicit content-block cache marks for the system instructions and growing conversation, with at most four marks. Earlier boundaries remain reachable across large parallel tool batches and image turns; empty assistant tails do not prevent marking the preceding content. Other model families use the gateway's caching behavior without Claude-specific fields. See [Token Harbor's prompt-caching guide](https://status.tokenharbor.ai/docs/api/prompt-caching).

clai bypasses Token Harbor's exact-response lookup so agent requests receive fresh generations. This still allows upstream prompt caching, which reuses input processing rather than replaying an old answer. Cache read and creation counts are parsed from both OpenAI-compatible and Anthropic-shaped usage responses.

### Interpreting cache usage

Use `/usage` to inspect reported cached input and cache writes. An initial cacheable request establishes an entry; later requests can reuse the unchanged portion. A model or endpoint change, credential rotation, provider fallback, compaction, an expired cache, or a prompt below the model's minimum cacheable length can require fresh processing. Stable prefixes improve reuse, while cache availability and actual hit rates remain controlled by the upstream provider.

## Credential management and fallback

- Repeating `clai set <provider>` adds credentials, up to 10 per provider. `--stdin` reads a credential from standard input; `--skip-ping` saves it without provider validation.
- `/set` opens the key editor. Select an active key or disable a key without deleting it; disabled keys are skipped during rotation.
- `clai keys` and `/keys` display masked credentials. `clai unset <provider>` removes stored credentials; environment credentials remain available while set in the launching environment.
- Applicable authentication, quota, rate-limit, and server failures can rotate credentials. The most recently successful credential is preferred.
- Cross-provider fallback is opt-in through `/fallback on`. `/freeonly on` restricts fallback by clai's configured provider categories; this filter does not determine a model's price or account bill.

Saved credentials are retained in the plaintext recovery file `~/.clai/keys.json`, with restricted POSIX permissions, and are also written to the OS keyring when available. See [configuration and privacy](guides/configuration.md).

## Web search

Web search is configured independently from the model provider.

| Search backend | Environment variable |
| --- | --- |
| DuckDuckGo | None required; initial default. |
| Brave | `BRAVE_SEARCH_API_KEY` |
| Tavily | `TAVILY_API_KEY` |
| Exa | `EXA_API_KEY` |

```sh
clai set tavily --from-env TAVILY_API_KEY
clai search-provider tavily
```

In the interactive console, `/search` opens the search picker; `/search <provider>` switches directly and `/search-provider` is an alias.
