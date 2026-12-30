import {
  ANTIGRAVITY_DISPLAY_NAME,
  CHATGPT_SUBSCRIPTION_DISPLAY_NAME,
  GITHUB_COPILOT_DISPLAY_NAME,
  KIRO_DISPLAY_NAME,
  SUPERGROK_DISPLAY_NAME,
} from "./provider-identity.js";

import { gatewayInfo, mapGateways } from "./gateways/registry.js";

export const providerInfo: Record<string, string> = {
  ...mapGateways(gatewayInfo),
  subq: `SubQ — native Responses API for Savant

  API          https://api.subq.ai/v1/responses
  Credential   SUBQ_API_KEY or clai set subq <key>
  Get a key    https://console.subq.ai/
  Activate     clai use subq
  Default      subq-savant-1.4 · 4,000,000 context · 128,000 output
  Reasoning    Always on: low, high (default), max

  /model refresh lists Responses models available to this key, including
  subq-savant-1.5 when enabled. New Savant IDs inherit the limits and
  efforts above unless the catalog overrides them. Snap is Decisions-only.
  Repeat clai set subq to add keys; clai keys lists them and /set manages slots.
  Optional base URL: SUBQ_BASE_URL or clai set subq --url <url>.

  SubQ stores Responses turns and uploaded files. clai reuses a matching
  response ID to send only new input, and replays local history when needed.
  Replayed history counts as input. Chaining does not guarantee a cache hit.

Docs: https://docs.subq.ai/endpoints/responses-api/`,
  hinoki: `Hinoki — offensive-security inference

  API          https://inference.hinoki.security/v1
  Credential   HINOKI_API_KEY or clai set hinoki
  Default      hinoki-offensive
  Models       Live /models catalog; published context/output limits and capabilities

  /effort follows advertised or runtime-learned model settings, with the verified
  endpoint effort vocabulary when the catalog omits them. Reasoning is displayed
  when returned; hidden reasoning tokens still count in /usage.
  Full conversation and tool-result history is sent on every request; saved
  response IDs are not used. Chat Completions provides token/tool streaming.
  Images, native tools, parallel calls, subagents, cancellation, and multiple keys
  use the shared provider lifecycle. Catalog capabilities override fallback facts.
  Stable message/tool prefixes and a per-session prompt_cache_key preserve cache
  affinity. /usage reports measured input, output, cached input, and reasoning.
  Cache hits are upstream-controlled, not guaranteed. Workspace credit balances
  are not available through this integration; consult Hinoki for those.
  HINOKI_BASE_URL or a saved endpoint overrides the default API URL.

Setup: clai set hinoki · clai use hinoki · /model
Website: https://hinoki.security`,
  constellation: `Constellation Gate — OpenAI-compatible model gateway

  API          https://gateway.constellationgate.ai/v1
  Credential   GATE_API_KEY or clai set constellation (sk-gw-…)
  Default      openai/gpt-5-4-mini
  Models       Live /models catalog; context/output limits, reasoning, vision, and tools

  /effort uses advertised or runtime-learned settings for the selected model.
  Gate's catalog currently advertises reasoning support, not effort vocabularies;
  clai learns missing settings through the shared reasoning negotiation lifecycle.
  Stable message/tool prefixes preserve upstream cache reuse. Cached input,
  cache writes, reasoning tokens, and live context use API usage counters.
  Cache hits depend on the selected upstream and are not guaranteed.
  Streaming, local tools, parallel calls, subagents, key rotation, and cancellation
  use the shared provider lifecycle. This integration uses pay-through-Gate auth;
  bring-your-own-upstream credentials are not configured by this provider.
  Key validation sends a one-token generation because /models is public.
  Gate balance and model-specific access restrictions still apply.

Setup: clai set constellation · clai use constellation · /model
Keys: https://app.constellationgate.ai/
Docs: https://docs.constellationgate.ai/guides/openai-sdk/`,
  river: `River — chat, images, function tools, and streamed reasoning

  API          https://api.river.ai/v1
  Credential   RIVER_API_KEY or clai set river
  Default      deepseek-ai/DeepSeek-V4.1-Flash
  Models       Discovered from /models; limits and efforts come from River's published
               model docs, refreshed at discovery, with live metadata taking precedence

  Kimi-K3: 1,048,576 context; none / low / high / max.
  DeepSeek-V4.1-Flash: 1,048,576 context; 393,216 output; none / low / high / max.
  NVIDIA-Nemotron-3.5-Super-VL: 1,048,576 context; none / medium / high.
  GLM-5.3-Flash: 1,048,576 context; 128K output; low / high / max (required).
  GLM-5.3: 1,048,576 context; text only; low / high / max (required).
  Qwen3.8-27B-FP8: 262,144 context; none / low / medium / xhigh.
  clai conservatively caps documented GLM output at 128,000 until live metadata.
  /effort follows the selected model's supported settings.
  DeepSeek V4 uses recommended sampling defaults; sustained exact repetition
  stops the stream rather than spending the remaining budget. Max effort is preserved.
  Unchanged history prefixes can reuse River's automatic cache when available;
  clai sends a stable per-session prompt_cache_key for replica affinity.
  Cached input and reasoning tokens use API usage counters; hits are not guaranteed.
  Multiple keys, key rotation, local tools, subagents, images, and cancellation
  use the shared provider lifecycle. RIVER_BASE_URL or --url overrides the endpoint.

Setup: clai set river · clai use river · /model
Keys: https://console.river.ai/keys
Docs: https://docs.river.ai/guides/inference/`,
  sarvam: `Sarvam Token Factory

  API          https://api.sarvam.ai/v2
  Credential   SARVAM_API_KEY or clai set sarvam
  Default      glm5.3-flash
  Models       /model refresh reads the live catalog and model details

  Supports streaming, function tools, inline images on vision models, and
  model-specific reasoning shown in /effort. Add multiple keys with /set sarvam.
  Chat Completions uses per-session cache affinity on gemma4. Both APIs report
  cached-input tokens when the service supplies them.

  Set SARVAM_WIRE_API=responses to select the stateless Responses API.
  SARVAM_BASE_URL or clai set sarvam --url <url> overrides the endpoint.

Setup: clai set sarvam · clai use sarvam · /model
Docs: https://docs.sarvam.ai/api/token-factory`,
  grok: `Grok (xAI) — Responses API, vision, reasoning, and native tools

  Credential   XAI_API_KEY or clai set grok
  Endpoint     https://api.x.ai/v1 (override: XAI_BASE_URL)
  Models       Live xAI language model catalog; /model refresh to reload
  Caching      Automatic prefix caching with session affinity

  To use a SuperGrok or X Premium subscription instead of an API key, use the
  separate supergrok provider: clai auth supergrok`,
  supergrok: `${SUPERGROK_DISPLAY_NAME} — sign in with your Grok or X account

WHAT IT IS
  Uses the Grok models included in a SuperGrok or X Premium subscription. It is
  separate from the grok provider, which bills an xAI API key.

  Base URL   https://cli-chat-proxy.grok.com/v1 (the Grok CLI backend)
  Auth       xAI device sign-in — the browser opens automatically on a desktop;
             over SSH, approve the printed link and code on any device
  Endpoints  /responses · /models-v2 · /models · /billing · /user

MODELS
  /model, context limits, and /effort levels come from your account's live
  catalog, so new models appear without a clai update. /model refresh reloads.
  Vision, reasoning, native tools, and automatic prompt caching are supported.
  xAI decides which plans and models have access.

ACCOUNTS
  /set supergrok adds, refreshes, reorders, disables, or removes accounts. clai
  switches accounts on auth, quota, and rate-limit errors. Tokens refresh
  automatically and are shared safely between running clai sessions.
  /usage shows the active account, plan, limits, and reset times.

SETUP
  1. Sign in:          clai auth supergrok   (--browser or --headless to choose)
  2. Or import:        clai auth supergrok --import   (reuses ~/.grok/auth.json)
  3. Switch to it:     clai use supergrok
  For CI, SUPERGROK_ACCESS_TOKEN accepts a short-lived access token.

  Importing shares one rotating session with the Grok CLI, so the Grok CLI may
  ask you to sign in again. A separate clai sign-in avoids this.`,
  mistral: `Mistral — native chat, multimodal input, tools, and reasoning

  API          https://api.mistral.ai/v1
  Credential   MISTRAL_API_KEY or clai set mistral
  Default      mistral-small-latest
  Models       Discovered from /models, with aliases and chat-capable fine-tunes

  Context, vision, tools, and temperature defaults use live model metadata.
  /effort lists advertised or documented settings for the selected model.
  Native thinking is displayed separately and retained for compatible replay.
  Session prompt-cache affinity is stable; cached tokens use API usage counters.
  Local tools, parallel calls, subagents, key rotation, and cancellation work
  through the same request lifecycle as other clai providers.

  MISTRAL_BASE_URL or clai set mistral --url <url> selects a regional endpoint.
  EU: https://api.eu.mistral.ai/v1 · US: https://api.us.mistral.ai/v1

Setup: clai set mistral · clai use mistral · /model
Docs: https://docs.mistral.ai/api/endpoint/chat`,
  free: `Free — keyless OpenAI-compatible models

WHAT IT IS
  The default provider for a fresh clai install. It bundles two keyless
  gateways behind one provider id, namespaced by source:
    free-1/<model>   https://opencode.ai/inference/v1
    free-2/<model>   https://api.kilo.ai/api/gateway
  Both serve free models with NO API key — requests are forwarded without an
  Authorization header. Chat Completions with SSE streaming, native tool
  calling and reasoning_content thinking all work. A bare model id with no
  free-N/ prefix routes to free-1.

  Auth       none for free models (Bearer only if you add a key)
  Endpoints  /models · /chat/completions on both gateways

MODELS
  /model lists the live catalogs from both gateways (each cached for up to
  30 minutes), namespaced by source:
    free-2/kilo-auto/free                      (clai default)
    free-1/mimo-v2.6-flash-free
    free-1/mimo-v2.5-free
    free-1/deepseek-v4-flash-free
    free-1/nemotron-3.5-lightning-free
    free-2/stepfun/step-3.7-flash:free
    free-2/nvidia/nemotron-3-ultra-550b-a55b:free
  free-1 ids end in -free; free-2 ids end in :free or /free (the free-2
  catalog also flags them with isFree). Premium models stay hidden unless
  you add a key. The free sets rotate upstream and models can be delisted
  without notice — treat availability as transient and just pick another id
  from /model.

COST
  Free. No signup, no key, no card. The trade-off is reliability: free tiers
  are capacity-constrained, rate limited and occasionally down. If a request
  fails, retry once — and for dependable daily use set a key for any other
  provider (clai set <provider> <key>, then clai use <provider>).

SETUP
  None. A fresh install already uses this provider.
  Optional: clai set free <key>   unlock premium models on your account
  Optional env var: FREE_API_KEY  (used when nothing is stored)

GOOD TO KNOW
  - Premium models without a key fail fast with a 402-style message instead
    of proxying an upstream 401.
  - Reasoning models stream thinking as reasoning_content; clai folds it
    into the usual thinking block, so /think and /effort behave normally.
  - Classed as free-cloud, so /freeonly on keeps it in the fallback chain.`,
  tokenrouter: `TokenRouter — one key for frontier open models

WHAT IT IS
  An OpenAI-compatible gateway that fronts Kimi, DeepSeek, Qwen, GLM, GPT-OSS
  and MiniMax behind a single bearer key and base URL. Chat Completions plus
  the Responses API upstream; clai uses Chat Completions with SSE streaming,
  native tool calling and JSON mode.

  Base URL   https://api.tokenrouter.com/v1   (override if your account uses
             a different host — see ENDPOINTS below)
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /chat/completions

MODELS
  Ids are namespaced by vendor and case-sensitive (moonshotai/kimi-k3, not
  "Kimi K3"). /model reads the live list from /models, filtered to the
  channels your key can actually reach.

COST
  Prepaid balance billed per token; the dashboard header shows what is left.
  There is no published free tier, so treat it as paid: clai classes it
  paid-cloud and /freeonly on keeps it out of the fallback chain. Prices vary
  a lot between the flash/fast variants and the pro ones.

SETUP
  1. Create an API key in your TokenRouter account under API Keys.
  2. clai set tokenrouter sk-yourKey
  3. clai use tokenrouter
  4. /model moonshotai/kimi-k3      (or any id from /model)

MANAGING KEYS AND ENDPOINTS IN clai
  clai set tokenrouter <key>            add a key (up to 10, rotated on failure)
  clai keys                             masked keys + the active endpoint
  clai unset tokenrouter                remove every stored key
  /set tokenrouter                      TUI: endpoint editor, then key editor
  /info tokenrouter                     this page

  Base URL (optional — defaults to api.tokenrouter.com):
  clai set tokenrouter --url https://tokenrouter.me/v1
  clai set tokenrouter --url <a> --url <b>   store several, sticky active one
  clai unset tokenrouter --url               back to the default
  TOKENROUTER_BASE_URL overrides the whole list.

GOOD TO KNOW
  - Reasoning models return their thinking in reasoning_content; clai folds it
    into the usual thinking block, so /think and /effort behave normally.
  - max_tokens above a model's ceiling is clamped by the gateway rather than
    rejected, but prompt + max_tokens must still fit the context window.
  - The model field in responses may echo a fully-qualified upstream path
    instead of the id you sent. That is expected.
  - Env var: TOKENROUTER_API_KEY (used when nothing is stored).

Docs: https://docs.tokenrouter.me`,
  tokenharbor: `Token Harbor — one Universal Key for every frontier model

WHAT IT IS
  An OpenAI- and Anthropic-compatible gateway that fronts Claude, GPT, Gemini,
  Grok, Kimi, Qwen, GLM, DeepSeek and more behind a single thk_live_ key.
  clai uses /v1/chat/completions with SSE streaming, native tool calling and
  live reasoning streaming.

  Base URL   https://tokenharbor.ai/v1   (override — see ENDPOINTS below)
  Auth       Authorization: Bearer thk_live_…
  Endpoints  /models · /chat/completions

MODELS
  /model reads the live catalog from /v1/models and lists chat-capable models
  only (image generators and embeddings are filtered out). Context windows,
  input modalities and the reasoning efforts each model accepts are taken
  from that catalog whenever the gateway reports them, so /effort offers
  exactly what the selected model supports and new models appear without a
  clai update. Ids are case-sensitive, e.g. claude-sonnet-5.5, gpt-6-astra.

CACHING
  - Claude models: clai places its own ephemeral cache marks on the system
    prompt and the tail of the conversation (at most four, as content blocks)
    to make history eligible for upstream prompt caching. Token Harbor
    never rewrites a request that already carries a mark.
    Hits still depend on prefix reuse, minimum length, routing, and the
    five-minute cache lifetime. Cache writes are not cache hits.
  - Other models cache upstream automatically when supported; clai adds nothing.
  - Gateway response caches (exact and semantic) are bypassed with
    X-TH-Cache-Control: bypass so an agent never gets a stale answer to a
    similar-looking question. Vendor prompt caching is unaffected.
  - Cached tokens are read from usage.cache_read_input_tokens /
    usage.cache_creation_input_tokens and shown in the usage totals.

COST
  Metered per token at the upstream price (see /models on the site). Free
  accounts are limited to 60 requests/minute and 1,800/hour; paid accounts
  have no request-rate limit. Classed paid-cloud, so /freeonly on keeps it
  out of the fallback chain.

SETUP
  1. Create a key at https://tokenharbor.ai/dashboard/api-keys
  2. clai set tokenharbor thk_live_yourKey
  3. clai use tokenharbor
  4. /model claude-sonnet-5.5      (or any id from /model)

MANAGING KEYS AND ENDPOINTS IN clai
  clai set tokenharbor <key>            add a key (up to 10, rotated on failure)
  clai keys                             masked keys + the active endpoint
  clai unset tokenharbor                remove every stored key
  /set tokenharbor                      TUI: endpoint editor, then key editor
  /info tokenharbor                     this page

  Base URL (optional — defaults to tokenharbor.ai):
  clai set tokenharbor --url https://gateway.example.com/v1
  clai unset tokenharbor --url               back to the default
  TOKENHARBOR_BASE_URL overrides the whole list.

GOOD TO KNOW
  - A leaked key is billed to your wallet. Give each machine its own key and
    set a spending cap on it in the dashboard; revoke one key without
    touching the others.
  - Rate limits answer HTTP 429 with Retry-After; clai waits and retries.
  - Env var: TOKENHARBOR_API_KEY (used when nothing is stored).

Docs: https://tokenharbor.ai/docs`,
  refuseless: `Refuseless — hosted inference for refusal-removed open weights

WHAT IT IS
  An OpenAI-compatible host for abliterated GLM, DeepSeek and MiniMax models
  and their standard-weight variants. clai uses /v1/chat/completions with SSE
  streaming, native tool calling and live reasoning_content streaming.

  Base URL   https://api.refuseless.com/v1   (override — see ENDPOINTS below)
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /chat/completions

MODELS
  /model reads GET /v1/models with your key, so private models granted to the
  account are listed too. Context windows, image input and the reasoning
  levels each model accepts (off, low, high, max) come from that catalog:
  /effort offers exactly those levels, and a model that does not list "off"
  always reasons. Refuseless rejects minimal, medium and xhigh, so clai maps
  them to the nearest level the model accepts. Text-only models never receive
  image attachments.

CACHING
  Prefix caching is automatic; clai keeps the system prompt, tools and
  history byte-stable between turns and reads usage.prompt_tokens_details.
  cached_tokens into the usage totals. Reuse depends on the server's cache
  window and prompt length.

COST
  Metered in credits. HTTP 402 means the balance is empty; a stream that runs
  out mid-generation ends with an insufficient_credits error. 429 model_busy
  and model_warming carry Retry-After and clai waits and retries.

SETUP
  1. Create a key in the Refuseless console (https://docs.refuseless.com/quickstart)
  2. clai set refuseless <key>
  3. clai use refuseless
  4. /model deepseek-v4.1-flash-abliterated      (or any id from /model)

MANAGING KEYS AND ENDPOINTS IN clai
  clai set refuseless <key>             add a key (up to 10, rotated on failure)
  clai keys                             masked keys + the active endpoint
  clai unset refuseless                 remove every stored key
  /set refuseless                       TUI: endpoint editor, then key editor
  /info refuseless                      this page

  Base URL (optional — defaults to api.refuseless.com):
  clai set refuseless --url https://gateway.example.com/v1
  clai unset refuseless --url           back to the default
  REFUSELESS_BASE_URL overrides the whole list.

GOOD TO KNOW
  - Env var: REFUSELESS_API_KEY (used when nothing is stored).
  - Anthropic Messages and Responses endpoints exist but clai uses chat
    completions, which carries reasoning_content and tool calls natively.

Docs: https://docs.refuseless.com`,
  unrestricted: `Unrestricted — pay-per-token uncensored coding and chat models

WHAT IT IS
  An OpenAI- and Anthropic-compatible API for uncensored Qwen, MiMo, GLM and
  DeepSeek models. clai uses /v1/chat/completions with SSE streaming, native
  tool calling and live reasoning_content streaming.

  Base URL   https://api.unrestricted.sh/v1   (override — see ENDPOINTS below)
  Auth       Authorization: Bearer unr_sk_…
  Endpoints  /models · /chat/completions

MODELS
  /model reads the live catalog from GET /v1/models. Context windows, maximum
  output and image input come from that catalog, so /context and image
  attachments follow the selected model. The catalog does not publish
  reasoning levels; /effort offers the standard ladder. "none" switches
  thinking off on every model, and any other level switches it on (Qwen caps
  reasoning at 1,024 / 4,096 / 16,384 tokens for low / medium / high and above).

CACHING
  Cached input is billed at a lower rate automatically; clai keeps the prompt
  prefix byte-stable and reads usage.prompt_tokens_details.cached_tokens into
  the usage totals.

LIMITS
  Concurrent requests per account: 3 (5 on Pro, 8 on Max), shared by every
  key. Excess requests get HTTP 429 concurrent_request_limit with Retry-After
  and cost nothing; clai waits and retries. 402 insufficient_funds means the
  balance is empty, and 403 api_locked means funds must be added once to
  unlock API keys.

SETUP
  1. Create a key at https://unrestricted.sh (it starts with unr_sk_)
  2. clai set unrestricted unr_sk_yourKey
  3. clai use unrestricted
  4. /model qwen3.8-27b-uncensored      (or any id from /model)

MANAGING KEYS AND ENDPOINTS IN clai
  clai set unrestricted <key>           add a key (up to 10, rotated on failure)
  clai keys                             masked keys + the active endpoint
  clai unset unrestricted               remove every stored key
  /set unrestricted                     TUI: endpoint editor, then key editor
  /info unrestricted                    this page

  Base URL (optional — defaults to api.unrestricted.sh):
  clai set unrestricted --url https://gateway.example.com/v1
  clai unset unrestricted --url         back to the default
  UNRESTRICTED_BASE_URL overrides the whole list.

GOOD TO KNOW
  - Env var: UNRESTRICTED_API_KEY (used when nothing is stored).
  - Requests can run for up to 5.5 minutes; waking a sleeping GPU adds a
    $0.01 fee.

Docs: https://unrestricted.sh/reference`,
  unaligned: `Unaligned — one key for uncensored open weights and frontier models

WHAT IT IS
  A gateway that serves uncensored and abliterated GLM and DeepSeek models
  next to GPT, Claude, Grok, Kimi, MiMo and Gemini models under one balance.
  clai uses the OpenAI format (/openai/v1/chat/completions) with SSE
  streaming, native tool calling and live reasoning streaming.

  Base URL   https://api.unaligned.pw/openai/v1   (override — see ENDPOINTS below)
  Auth       Authorization: Bearer sk-unal-…
  Endpoints  /models · /chat/completions

MODELS
  /model reads the public catalog at https://api.unaligned.pw/v1/models
  (the key is not needed to browse it). Context windows, maximum output,
  image input and whether a model reasons come from that catalog. The
  catalog does not publish reasoning levels, so /effort offers the standard
  ladder for the selected model family. Images are sent inline as data URLs
  (JPEG, PNG, GIF or WebP, up to 5 MB each) and only to models marked as
  vision-capable.

CACHING
  Cached input is billed at a lower rate automatically. clai keeps the
  prompt prefix byte-stable, sends a per-session prompt_cache_key (unknown
  fields are ignored by the gateway) and reads cached tokens from the usage
  block.

COST
  All keys share one balance. HTTP 401 means the key is wrong or revoked and
  402 means the balance is empty. The gateway has no endpoint that checks a
  key without spending, so a mistyped key is only detected on the first
  request.

SETUP
  1. Create a key under Dashboard → API keys at https://unaligned.pw (sk-unal-…)
  2. clai set unaligned sk-unal-yourKey
  3. clai use unaligned
  4. /model gpt-6-luna      (or any id from /model)

MANAGING KEYS AND ENDPOINTS IN clai
  clai set unaligned <key>              add a key (up to 10, rotated on failure)
  clai keys                             masked keys + the active endpoint
  clai unset unaligned                  remove every stored key
  /set unaligned                        TUI: endpoint editor, then key editor
  /info unaligned                       this page

  Base URL (optional — defaults to api.unaligned.pw):
  clai set unaligned --url https://gateway.example.com/openai/v1
  clai unset unaligned --url            back to the default
  UNALIGNED_BASE_URL overrides the whole list.

GOOD TO KNOW
  - Env var: UNALIGNED_API_KEY (used when nothing is stored).
  - The Responses API is stateless here (store: false); clai uses chat
    completions.

Docs: https://unaligned.pw/docs`,
  respan: `Respan — AI gateway with routing, logging and one key for every model

WHAT IT IS
  An OpenAI-compatible gateway that routes to OpenAI, Anthropic, Google,
  DeepSeek and many other providers. clai sends chat completions to the
  gateway with SSE streaming, native tool calling and live reasoning
  streaming. Every request is logged in your Respan project.

  Base URL   https://gateway.respan.ai/v1   (override — see ENDPOINTS below)
  Auth       Authorization: Bearer <Respan API key>
  Endpoints  /chat/completions

MODELS
  /model reads https://api.respan.ai/api/v1/models with your key, which lists
  the models your project can call, and keeps token-priced chat models only
  (image, audio, video and embedding entries are hidden). Context windows
  come from that catalog. It does not publish reasoning levels or image
  support, so /effort offers the standard ladder for the model family and
  images are sent to families known to accept them.
  Ids carry no vendor prefix (gpt-5.5, claude-sonnet-4.5). A provider-qualified
  id pins the call to one provider's offering.

CACHING
  - Claude models: clai places ephemeral cache_control marks on the system
    prompt and the tail of the conversation (at most four, as content
    blocks), which the gateway forwards to Anthropic.
  - OpenAI models: caching is automatic and clai sends a per-session
    prompt_cache_key; the gateway drops it for other providers.
  - DeepSeek models cache repeated prefixes automatically.
  - Cached tokens are read from usage.prompt_tokens_details.cached_tokens,
    usage.cache_read_input_tokens and usage.prompt_cache_hit_tokens.

COST
  Calls on provider keys you saved with BYOK are billed by the provider;
  other calls are charged to Respan credits. HTTP 401 activation_required
  means the account needs credits or a provider key; 403 means the Respan
  key is invalid or expired.

SETUP
  1. Create a key with Gateway enabled at
     https://platform.respan.ai/platform/gateway/api-keys
  2. clai set respan <key>
  3. clai use respan
  4. /model gpt-5.5      (or any id from /model)

MANAGING KEYS AND ENDPOINTS IN clai
  clai set respan <key>                 add a key (up to 10, rotated on failure)
  clai keys                             masked keys + the active endpoint
  clai unset respan                     remove every stored key
  /set respan                           TUI: endpoint editor, then key editor
  /info respan                          this page

  Gateway URL (optional — defaults to gateway.respan.ai):
  clai set respan --url https://gateway.example.com/v1
  clai unset respan --url               back to the default
  RESPAN_GATEWAY_BASE_URL overrides the whole list. A custom gateway URL
  reads its catalog from <url>/models.

GOOD TO KNOW
  - Env var: RESPAN_API_KEY (used when nothing is stored).
  - clai routes completions through the gateway only; Respan tracing and the
    Respan CLI are separate and are not configured by clai.

Docs: https://www.respan.ai/docs/ai-gateway/quickstart`,
  silkcompute: `Silk Compute — abliterated Kimi, Hy4, DeepSeek and GLM on prepaid credits

WHAT IT IS
  An OpenAI-, Responses- and Anthropic-compatible API for uncensored and
  standard Kimi K3.1, Hy4, DeepSeek V4.1 and GLM-5.3 models, 1M tokens of
  context on every model. clai uses /v1/chat/completions with SSE streaming,
  native tool calling and live reasoning_content streaming.

  Base URL   https://api.silkcompute.com/v1   (override — see ENDPOINTS below)
  Auth       Authorization: Bearer sk-…
  Endpoints  /models · /chat/completions

MODELS
  /model reads GET /v1/models with your key (the list needs a key). Context
  window, maximum output and the reasoning levels each model accepts (none,
  low, high, max) come from that catalog, so /context and /effort follow the
  selected model and new models appear without a clai update. Other effort
  names are mapped to the nearest level the model accepts. "none" asks for
  the least thinking the model allows; it does not always switch thinking
  off. The catalog does not publish image support; images go to models that
  take them (Kimi K3.1 and Hy4) and, for any other model, are removed and the
  model remembered as text-only if the server rejects them.

CACHING
  Prefix caching is automatic on every model. clai keeps the system prompt,
  tool definitions and earlier turns byte-stable between turns, sends
  assistant messages back unchanged (including reasoning_content on tool
  turns) and reads usage.prompt_tokens_details.cached_tokens into the usage
  totals. Cached input is billed at a lower rate.

LIMITS
  8 requests run at once per account (1 while the balance is under $1), and a
  request over 8 MiB is rejected with 413. A ninth request waits up to 5
  seconds, then gets 429 concurrent_request_limit with Retry-After; clai waits
  and retries. 402 insufficient_credits means the balance is empty. Thinking
  counts toward the output limit, so a long-thinking model can end with
  finish_reason length and no answer text; raise the output limit if so.

SETUP
  1. Create a key at https://platform.silkcompute.com/api-keys and add credits
     at https://platform.silkcompute.com/billing
  2. clai set silkcompute sk-yourKey
  3. clai use silkcompute
  4. /model deepseek-v4.1-flash-1017-uncensored      (or any id from /model)

MANAGING KEYS AND ENDPOINTS IN clai
  clai set silkcompute <key>            add a key (up to 10, rotated on failure)
  clai keys                             masked keys + the active endpoint
  clai unset silkcompute                remove every stored key
  /set silkcompute                      TUI: endpoint editor, then key editor
  /info silkcompute                     this page

  Base URL (optional — defaults to api.silkcompute.com):
  clai set silkcompute --url https://gateway.example.com/v1
  clai unset silkcompute --url          back to the default
  SILK_BASE_URL overrides the whole list.

GOOD TO KNOW
  - Env var: SILK_API_KEY (used when nothing is stored). Aliases: silk,
    silk-compute.
  - Hosted tools such as web search, previous_response_id and PDFs are not
    available; clai sends the whole conversation each turn.

Docs: https://silkcompute.com/docs`,
  lightning: `Lightning AI Model APIs — one key for OpenAI, Anthropic, Google
and Lightning-hosted open models

WHAT IT IS
  An OpenAI-compatible gateway at https://lightning.ai/api/v1 that fronts
  frontier models from several vendors plus open models Lightning serves
  itself. One account, one key, no per-vendor subscriptions, billed by the
  token. Model ids are vendor-namespaced:
    openai/gpt-5, openai/o3, openai/gpt-5.6-sol
    anthropic/claude-opus-4-8, anthropic/claude-sonnet-4-6
    google/gemini-3.5-flash, google/gemini-2.5-pro
    lightning-ai/gpt-oss-120b, lightning-ai/deepseek-v4-pro,
    lightning-ai/nemotron-3-ultra-550b-a55b, lightning-ai/gemma-4-31B-it

FREE TIER — WHAT YOU GET
  New accounts get up to 40 million free tokens to start, and the docs
  advertise no subscription or credit card to begin. After that it is
  pay-per-token at each model's rate — the /models endpoint returns the
  per-token input and output price for every id, so nothing is hidden.

  Rate limits by plan (requests/min · tokens/min):
    Free         15 ·  120,000
    Pro          20 ·  120,000
    Teams        30 ·  150,000
    Enterprise  300 ·  unlimited

  Signing up needs a non-virtual phone number, and the free grant is once
  per person — a second account does not get a second grant.

SETUP — STEP BY STEP
  1. Create an account at https://lightning.ai
  2. Open the Model APIs page and reveal your key:
       https://lightning.ai/lightning-ai/model-apis/models?showApiKey=true
  3. Give it to clai:
       clai set lightning <your-api-key>
       clai use lightning
  4. Pick a model — /model lists the live catalog from the gateway:
       /model openai/gpt-5
       /model lightning-ai/gpt-oss-120b     (cheapest open-weight option)

  Or export it instead of storing it:
       LIGHTNING_API_KEY=<your-api-key>

MANAGING KEYS AND ENDPOINTS IN clai
  clai set lightning <key>            add a key (up to 10, rotated on failure)
  clai set lightning <key2>           add another; the last that worked is sticky
  clai keys                           masked keys + the active endpoint
  clai unset lightning                remove every stored key
  /set lightning                      TUI: endpoint editor, then multi-key editor
  /info lightning                     this page

  Base URL (optional — defaults to the shared gateway above):
  clai set lightning --url <url>       add an endpoint, make it active
  clai set lightning --url <a> --url <b>   add several
  clai unset lightning --url           back to the default gateway
  /set lightning https://...           add + activate one endpoint

  Point it at a private Lightning Inference deployment or a proxy that speaks
  the same OpenAI routes; up to 10 URLs are stored with a sticky active one.
  LIGHTNING_BASE_URL overrides the whole list.

GOOD TO KNOW
  - The catalog lists one entry per published agent/preset, so the same model
    id appears more than once upstream; clai dedupes it for /model.
  - Cost varies enormously across the list — claude-opus and gpt-5.x cost
    dollars per million tokens while lightning-ai/gpt-oss-* are cents. Check
    the price on https://lightning.ai/models before long agent runs.
  - Streaming, native tool calling and reasoning_effort all work; clai sends
    the standard OpenAI knobs and retries without them if a model objects.
  - Classed as paid-cloud, so /freeonly on keeps it out of the fallback
    chain even while the free tokens last.
  - Model APIs are separate from Lightning Studios/GPU credits; the token
    grant is not the same balance as Studio compute credits.

Docs:   https://lightning.ai/docs/platform/inference/model-apis
Models: https://lightning.ai/models
API:    https://lightning.ai/api/v1 (OpenAI-compatible; /models, /chat/completions)`,
  modal: `Modal Endpoints — your own serverless OpenAI-compatible endpoint

WHAT IT IS
  Modal Endpoints deploy an open-weight model (Kimi, Qwen, DeepSeek, GLM,
  Gemma, GPT-OSS, Nemotron, or your own fine-tune) behind a low-latency
  request proxy. The endpoint serves the standard Chat Completions API under
  /v1, autoscales under load, and scales to zero when idle. The endpoint
  belongs to your workspace, so the base URL is unique to you:
    https://<workspace>--ep-<endpoint>.<region>.modal.direct/v1

FREE TIER — WHAT YOU GET AND WHAT IT COSTS
  Signing up is free. The Starter plan is $0/month + compute and includes
  $30 of free compute credit every month; you unlock it by adding a payment
  method, and nothing is charged until a month's usage passes the credit.
  Starter also includes 3 workspace seats, 100 containers + 10 GPU
  concurrency, region selection, and real-time metrics and logs.
  Team is $250/month + compute with $100/month of credit, 1000 containers
  and 50 GPU concurrency. Credit grants exist for early-stage startups and
  for academics (up to $10k).

  Billing is per-second compute (GPU + CPU) at standard Modal rates — not
  per token. Because endpoints scale to zero you pay only while a container
  is starting or serving; an idle endpoint costs nothing. Pinning compute to
  a region applies a price multiplier. The credit is granted per month, so
  keep an eye on the Credits figure in the dashboard header.

SETUP — STEP BY STEP
  1. Create a free account at https://modal.com
  2. Add a payment method (dashboard → settings → billing) to activate the
     $30/month credit.
  3. Install the CLI and log in:
       pip install modal
       modal setup      (browser login; writes tokens to ~/.modal.toml)
  4. Deploy an endpoint from the Endpoints tab in the dashboard, or:
       modal endpoint create --model moonshotai/Kimi-K3 --name kimi-k3
       modal endpoint create --model Qwen/Qwen3.5-4B --routing-region us-east
     Provisioning takes a few minutes. Region default is us-west.
  5. Copy the endpoint URL from the endpoint Overview page, or run
       modal endpoint list
  6. Create a proxy token pair (endpoints are authenticated by default):
       modal workspace proxy-tokens create
     This prints a token ID (wk-...) and a token secret (ws-...). THE SECRET
     IS SHOWN ONLY ONCE — copy it now; it cannot be retrieved later. You can
     also create one in the dashboard under workspace settings, and the
     endpoint Quickstart panel lists the token IDs you already have.
     On RBAC workspaces, also scope it to the endpoint's environment:
       modal workspace proxy-tokens allow <token-id> <environment>
  7. Point clai at it (URL from step 5, pair from step 6):
       clai set modal --url <endpoint-url>
       clai set modal wk-yourTokenId:ws-yourTokenSecret
       clai use modal
  8. Verify: "clai keys" shows the masked pair and the endpoint it points at,
     and /model lists the models the endpoint actually serves.

KEYS — WHAT IS NEEDED AND WHERE IT GOES
  Endpoint URL        stored in config as modalBaseUrl (not a secret)
  Proxy token ID      wk-...  sent as the Modal-Key header
  Proxy token secret  ws-...  sent as the Modal-Secret header

  There is no bearer API key. clai stores the pair as ONE secret shaped
  "<token-id>:<token-secret>" in the OS keychain (or ~/.clai/keys.json with
  restricted permissions when no keychain is available), so masking,
  rotation and /unset behave exactly like every other provider.

  Proxy tokens (wk-/ws-) are NOT Modal API tokens (ak-/as-). API tokens
  authenticate the CLI and SDK; they will not work as endpoint headers.

MANAGING ENDPOINTS AND KEYS IN clai
  Both are multi-entry lists with a sticky active choice, up to 10 each.

  clai set modal --url <endpoint>          add an endpoint, make it active
  clai set modal --url <a> --url <b>       add several in one call
  clai set modal --url <known endpoint>    re-activate one already stored
  clai set modal wk-id:ws-secret           add a token pair
  clai set modal                           prompt for the pair (input hidden)
  clai keys                                every endpoint + masked pairs, ★ active
  clai unset modal --url                   clear the endpoint list only
  clai unset modal                         clear the token pairs only
  /set modal                               TUI: endpoint editor, then keys
  /set modal https://...                   add + activate one endpoint
  /info modal                              this page

  One endpoint serves one model, so keep an endpoint per model you deploy and
  switch with clai set modal --url <that endpoint> — or star a row in the
  /set endpoint editor. Endpoints are not auto-rotated on failure, because a
  different endpoint serves a different model; token pairs DO rotate like any
  other provider (401 / 403 / 429 / 5xx / empty response moves to the next).

ENVIRONMENT VARIABLES (used only when nothing is stored)
  MODAL_BASE_URL              endpoint URL; overrides the stored list entirely
                              ("/v1" is appended if missing)
  MODAL_PROXY_TOKEN_ID        wk-...  both halves needed, or it is ignored
  MODAL_PROXY_TOKEN_SECRET    ws-...
  MODAL_SESSION_ID            optional sticky-session seed. Each conversation,
                              subagent and auxiliary stream keeps its own ID.
                              Standalone requests use this ID directly.

GOOD TO KNOW
  - Cold start: the first request after idle pays container start-up, which
    can take tens of seconds on a large model. clai allows up to 3 minutes
    for the first token before treating a stream as stalled.
  - The model name on the wire is the source repo id (e.g.
    moonshotai/Kimi-K3), not a Modal alias. /model reads the live list.
  - Endpoint URLs are stored as a list, so several deployments can live side
    by side; only the active one is used. "clai keys" shows them all.
  - Streaming, native tool calling, structured outputs and thinking all work.
    /effort on|off maps to Modal's reasoning toggle.
  - Finished experimenting? "modal endpoint stop <name>" tears the endpoint
    down so no stray request can wake it and spend credit.
  - Modal counts as paid-cloud, so /freeonly on keeps it out of the
    cross-provider fallback chain.

TROUBLESHOOTING
  401 / 403         wrong, revoked or unscoped pair — or an API token (ak-)
                    was pasted instead of a proxy token (wk-)
  404               endpoint URL is wrong, or the endpoint was stopped
  "endpoint URL is not configured"
                    run clai set modal --url <endpoint>
  model not found   send the repo id reported by /model or modal endpoint list
  slow first token  cold start; the endpoint had scaled to zero

Docs:    https://modal.com/docs/guide/endpoints
Auth:    https://modal.com/docs/guide/webhook-proxy-auth
Pricing: https://modal.com/pricing`,
  bynara: `Current Plan

Free
Daily token cap
0 / 7,000,000 used
7,000,000 remaining

Rate limit

10 req/min
Reset time

07.00 WIB
Plan expires

No expiry`,
  meta: `Meta Model API — Muse Spark (Meta Superintelligence Labs)

WHAT IT IS
  Meta's OpenAI-compatible API for agentic and coding workflows. It serves the
  Muse Spark lineup behind a single bearer key at https://api.meta.ai/v1.

  Base URL   https://api.meta.ai/v1
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /responses · /chat/completions · /messages
  Context    1,048,576 tokens (1M) for documented Muse Wonder, Spark and Ember models

MODELS
  muse-wonder-1.0            long-horizon coding and agentic model
  muse-spark-1.3             current general coding model (recommended)
  muse-spark-1.2             previous generation (clai default)
  muse-spark-1.1             earlier generation
  muse-ember-1.1             efficient execution model (524,288 max output)
  muse-ember-1.0             original Ember model (524,288 max output)

  clai discovers models from /v1/models and enriches limits and reasoning
  efforts automatically from Meta's Muse Code catalog when available for your
  key, falling back to documented defaults for known models when omitted.

  Muse Wonder, Spark and Ember are reasoning-first models: they always think
  internally before answering. /effort maps clai's effort onto the API's
  reasoning effort (minimal/low/medium/high/xhigh, plus max on muse-wonder-1.0,
  muse-spark-1.3, muse-ember-1.1 and muse-ember-1.0). "off" degrades to the
  lowest supported level because Muse does not support disabling reasoning —
  "none" returns HTTP 400.

COST
  Pay-as-you-go per token. Cached input tokens bill at a lower rate than
  uncached input. clai classes it paid-cloud, so /freeonly on keeps it out of
  the fallback chain.

SETUP
  1. Create an API key in your Meta Model API dashboard (MODEL_API_KEY).
  2. clai set meta <your-key>
  3. clai use meta
  4. /model muse-spark-1.2      (or any id from /model)

MANAGING KEYS IN clai
  clai set meta <key>            add a key (up to 10, rotated on failure)
  clai set meta <key2>           add another; the last that worked is sticky
  clai keys                      masked keys + the active endpoint
  clai unset meta                remove every stored key
  /set meta                      TUI: multi-key editor
  /info meta                     this page

GOOD TO KNOW
  - Reasoning, native tool calling, image understanding and prompt caching all
    work. Cached tokens arrive as usage.prompt_tokens_details.cached_tokens and
    show up in the usual usage footer.
  - Env var: MODEL_API_KEY (used when nothing is stored).

Docs: https://dev.meta.ai/docs`,
  fireworks: `Fireworks AI — OpenAI-compatible inference for open models

WHAT IT IS
  Fireworks serves open models behind an OpenAI-compatible API at
  https://api.fireworks.ai/inference/v1. One key, many models, billed per
  token. Chat Completions with SSE streaming, native tool calling, vision
  via image_url, structured outputs and reasoning all work.

  Base URL   https://api.fireworks.ai/inference/v1
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /chat/completions

MODELS (ids are fully-qualified — accounts/fireworks/models/<name>)
  accounts/fireworks/models/kimi-k2p6              (clai default) 256K ctx
  accounts/fireworks/models/kimi-k2-instruct-0905  256K ctx
  accounts/fireworks/models/deepseek-v3p1          128K ctx
  accounts/fireworks/models/glm-5p2                200K ctx
  accounts/fireworks/models/qwen3-235b-a22b        128K ctx
  accounts/fireworks/models/gpt-oss-120b           128K ctx
  /model reads the live list from /models (cached 1h).

COST
  Pay-as-you-go per token. No free tier — clai classes it paid-cloud so
  /freeonly on keeps it out of the fallback chain.

SETUP
  1. Create an API key at https://app.fireworks.ai/settings/users/api-keys
  2. clai set fireworks <your-key>
  3. clai use fireworks
  4. /model accounts/fireworks/models/kimi-k2p6

MANAGING KEYS IN clai
  clai set fireworks <key>           add a key (up to 10, rotated on failure)
  clai set fireworks <key2>          add another; last success is sticky
  clai keys                          masked keys
  clai unset fireworks               remove every stored key
  /set fireworks                     TUI: multi-key editor
  /info fireworks                    this page

GOOD TO KNOW
  - Reasoning models return thinking in reasoning_content; clai folds it
    into the usual thinking block so /think and /effort work.
  - Vision models accept image_url; clai sends images as OpenAI image_url
    blocks when the model supports vision.
  - Env var: FIREWORKS_API_KEY (used when nothing is stored).

Docs: https://docs.fireworks.ai
API:  https://docs.fireworks.ai/api-reference/introduction`,
  hetzner: `Hetzner Inference — OpenAI-compatible inference on EU infrastructure

WHAT IT IS
  Hetzner's experimental inference API at https://inference.hetzner.com/api/v1.
  OpenAI-compatible Chat Completions with SSE streaming, native tool calling
  and vision via image_url. Servers in Germany and Finland, outside the US
  CLOUD Act. Currently experimental — free during test phase, no SLA/DPA yet.

  Base URL   https://inference.hetzner.com/api/v1
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /chat/completions

MODELS
  Qwen/Qwen3.6-35B-A3B-FP8             current model (clai default) 262K ctx
  Qwen/Qwen3.6-35B-A3B                 alias without FP8 suffix
  /model reads the live list from /models (cached 1h). Additional models
  will be added based on demand.

COST
  Free during experimental phase — no billing yet. clai classes it free-cloud
  so /freeonly on keeps it in the fallback chain. Expect Hetzner pricing
  well below US hyperscalers once billing arrives.

SETUP
  1. Create an API token at https://experiments.hetzner.com/
  2. clai set hetzner <your-token>
  3. clai use hetzner
  4. /model Qwen/Qwen3.6-35B-A3B-FP8

MANAGING KEYS IN clai
  clai set hetzner <key>               add a key (up to 10, rotated on failure)
  clai set hetzner <key2>              add another; last success is sticky
  clai keys                            masked keys
  clai unset hetzner                   remove every stored key
  /set hetzner                         TUI: multi-key editor
  /info hetzner                        this page

GOOD TO KNOW
  - Qwen3 is a reasoning model: it thinks before answering. /effort on|off
    maps to chat_template_kwargs.enable_thinking so thinking can be disabled
    and the completion budget is not spent on hidden reasoning.
  - Vision: Qwen3.6 accepts images; clai sends them as OpenAI image_url blocks
    when the model supports vision.
  - Tool calling works via OpenAI tools; streaming and prompt caching work.
  - Env var: HETZNER_API_KEY (also HETZNER_INFERENCE_API_KEY, used when
    nothing is stored).

Docs: https://experiments.hetzner.com/docs/inference
API:  https://inference.hetzner.com/api/v1`,
  orcarouter: `OrcaRouter — one key for OpenAI, Anthropic, Google, DeepSeek,
Grok, Qwen, Kimi, MiniMax and GLM at provider cost price

WHAT IT IS
  An OpenAI-compatible gateway at https://api.orcarouter.ai/v1 that routes
  eleven upstream providers behind one bearer key, with zero token markup
  (you pay each provider's published price). Model ids are vendor-prefixed:
    openai/gpt-4o-mini, openai/gpt-5, openai/o3-mini
    anthropic/claude-sonnet-4.6, anthropic/claude-opus-4.7
    google/gemini-2.5-flash, google/gemini-3-pro-preview
    deepseek/deepseek-reasoner, grok/grok-4-fast-reasoning
    qwen/qwen3-max, kimi/kimi-k2.6, minimax/minimax-m2.7, z-ai/glm-5.1
  Chat Completions with SSE streaming, native tool calling, structured
  outputs (response_format json_schema), vision via image_url and a unified
  reasoning_effort knob all work.

  Base URL   https://api.orcarouter.ai/v1
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /chat/completions

MODELS
  Ids are namespaced by upstream vendor and case-sensitive. /model reads the
  live list from /models (cached 1h), filtered to models reachable over Chat
  Completions — image/video/tts/embedding ids are hidden. orcarouter/auto
  picks the cheapest model that fits the request.

REASONING
  One unified syntax: top-level reasoning_effort (low/medium/high, plus
  minimal/max on some models). The gateway translates it per upstream —
  OpenAI native, Claude thinking budgets, Gemini thinkingConfig, Grok
  native. /think and /effort map onto it; thinking arrives as
  reasoning_content and folds into the usual thinking block.

COST
  Zero markup: provider list price per token. Revenue comes from optional
  subscription plans, not inflated token cost. clai classes it paid-cloud,
  so /freeonly on keeps it out of the fallback chain.

SETUP
  1. Create an API key at https://www.orcarouter.ai/console (starts sk-…).
  2. clai set orcarouter sk-yourKey
  3. clai use orcarouter
  4. /model openai/gpt-4o-mini      (or any id from /model)

MANAGING KEYS IN clai
  clai set orcarouter <key>          add a key (up to 10, rotated on failure)
  clai set orcarouter <key2>         add another; the last that worked is sticky
  clai keys                          masked keys + the active endpoint
  clai unset orcarouter              remove every stored key
  /set orcarouter                    TUI: multi-key editor
  /info orcarouter                   this page

GOOD TO KNOW
  - Multi-key rotation, prompt caching, tool calling and compaction behave
    exactly like every other OpenAI-compatible provider.
  - Per-key options at creation: name, credit limit, expiration. Rate limits
    are workspace-level, not per-key.
  - Env var: ORCAROUTER_API_KEY (used when nothing is stored).

Docs: https://docs.orcarouter.ai
API:  https://api.orcarouter.ai/v1 (OpenAI-compatible; /models, /chat/completions)`,
  "merge-gateway": `Merge Gateway — one key for OpenAI, Anthropic, Google and
more through a unified gateway

WHAT IT IS
  A gateway at https://api-gateway.merge.dev/v1 that fronts several upstream
  vendors behind one key. It exposes two surfaces: its own Responses-style
  API at /v1 and a drop-in OpenAI-compatible surface at /v1/openai. clai
  uses the OpenAI-compatible surface, so streaming, native tool calling,
  prompt caching, reasoning effort and key rotation all behave exactly like
  every other OpenAI-compatible provider. Model ids are vendor-prefixed:
    openai/gpt-5.2, openai/gpt-4o-mini, openai/o4-mini
    anthropic/claude-sonnet-4-6, anthropic/claude-opus-4-6
    google/gemini-3.5-flash, google/gemini-2.5-pro
    deepseek/deepseek-reasoner, meta/llama-3.3-70b-instruct

  Base URL   https://api-gateway.merge.dev/v1/openai
  Auth       Authorization: Bearer <key>   (X-API-Key also sent)
  Endpoints  /models · /chat/completions

MODELS
  Ids are namespaced by upstream vendor and case-sensitive. /model reads the
  live list from /models (cached 1h) and hides ids that are not reachable
  over Chat Completions, so embedding/image/tts entries stay out of the
  picker. If the catalog cannot be fetched, a documented offline subset is
  shown instead.

REASONING
  Top-level reasoning_effort (low/medium/high) is translated by the gateway
  to each upstream's native reasoning shape. /think and /effort map onto it,
  and thinking arrives as reasoning_content, folded into the usual thinking
  block. clai only sends reasoning options to models that accept them, and
  retries once without them if a model rejects them.

COST
  Billed per token by plan. The free tier has a budget: once exhausted the
  gateway answers 402, which clai treats as a quota error and rotates to the
  next key or provider. clai classes it paid-cloud, so /freeonly on keeps it
  out of the fallback chain.

SETUP
  1. Create an API key at https://gateway.merge.dev (starts mg_…).
  2. clai set merge-gateway mg_yourKey
  3. clai use merge-gateway
  4. /model openai/gpt-5.2           (or any id from /model)

MANAGING KEYS IN clai
  clai set merge-gateway <key>       add a key (up to 10, rotated on failure)
  clai set merge-gateway <key2>      add another; the last that worked is sticky
  clai keys                          masked keys + the active endpoint
  clai unset merge-gateway           remove every stored key
  /set merge-gateway                 TUI: multi-key editor
  /info merge-gateway                this page

GOOD TO KNOW
  - Aliases: merge-gateway, mergegateway, merge, mg.
  - Errors follow the documented gateway table — 400 bad request, 401 auth,
    402 budget exhausted, 404 unknown model, 429 rate limit. Auth and quota
    errors switch keys immediately; 429 backs off first.
  - Env var: MERGE_GATEWAY_API_KEY (used when nothing is stored).

Docs: https://gateway.merge.dev
API:  https://api-gateway.merge.dev/v1/openai (OpenAI-compatible)`,

  explabs: `Experiential Labs — one key for Claude, GPT, Gemini, Kimi, GLM and
more through an OpenAI-compatible gateway

WHAT IT IS
  A gateway at https://api.experientiallabs.ai that fronts hosted providers,
  your own provider keys (BYOK) and platform-funded credits behind one key.
  Each model is a slug (claude-fable-5.1, gpt-5.6-sol, gemini-3.7-flash) that
  resolves through a provider waterfall with automatic failover — you get one
  OpenAI-shaped response. clai drives the OpenAI-compatible surface
  (Chat Completions + Responses), so streaming, native tool calling, prompt
  caching, reasoning effort and multi-key rotation behave exactly like every
  other OpenAI-compatible provider.

  Base URL   https://api.experientiallabs.ai/v1
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /chat/completions · /responses

MODELS
  /model lists the slugs your key can call, read live from /v1/models and
  enriched from the public catalog at /api/models (context window, vision,
  per-model reasoning efforts). Each is cached for up to 30 minutes; if the gateway
  is unreachable, a documented offline subset is shown. Image/embedding/batch
  slugs stay out of the picker.

REASONING
  reasoning_effort (low/medium/high/xhigh/max; minimal/none on some models)
  passes through when the route supports it and snaps to the nearest
  supported level otherwise — never a hard error. /think and /effort map
  onto it. The gateway discloses every substitution in
  x-experiential-ignored-parameters.

COST
  Two lanes, zero markup: pass-through (your BYOK provider key bills you
  directly) or platform-funded credits. Promotional free tiers exist (today
  gpt-6-astra and claude-fable-5.1); past the free allowance the gateway
  answers 429 insufficient_quota, which clai treats as a quota error and
  rotates keys or falls back. clai classes it paid-cloud, so /freeonly keeps
  it out of the fallback chain.

SETUP
  1. Mint a key at https://platform.experientiallabs.ai/settings/api-keys
     (starts xpl_…, shown once).
  2. clai set explabs xpl_yourKey
  3. clai use explabs
  4. /model claude-fable-5.1           (or any slug from /model)

MANAGING KEYS IN clai
  clai set explabs <key>       add a key (up to 10, rotated on failure)
  clai set explabs <key2>      add another; the last that worked is sticky
  clai keys                    masked keys + the active endpoint
  clai unset explabs           remove every stored key
  /set explabs                 TUI: multi-key editor
  /info explabs                this page

GOOD TO KNOW
  - Aliases: explabs, experiential, experientiallabs, experiential-labs, exp.
  - Errors follow the documented table — 400 invalid_request /
    invalid_parameter / unsupported_capability (fix the request), 401
    invalid_key, 403 model_not_granted (pick a slug from /v1/models), 429
    insufficient_quota / gateway_overloaded (backs off, then rotates),
    502/503/504 retried with backoff.
  - Env var: EXPLABS_API_KEY (used when nothing is stored).

Docs: https://platform.experientiallabs.ai/docs
  API:  https://api.experientiallabs.ai/v1 (OpenAI-compatible)`,
  vercel: `Vercel AI Gateway — a unified Responses API for OpenAI, Anthropic,
Google and other model providers

WHAT IT IS
  AI Gateway exposes an OpenAI Responses-compatible endpoint that routes
  provider/model ids such as openai/gpt-5.4-mini and
  anthropic/claude-sonnet-5 across supported upstream providers.

  Base URL   https://ai-gateway.vercel.sh/v1
  Auth       Authorization: Bearer <AI Gateway API key>
  Endpoints  /models · /responses

MODELS
  /model reads the public live catalog and caches it for up to 30 minutes.
  It keeps text-capable language models, registers model context, modalities
  and reasoning_options, and excludes image-generation, embeddings, audio and
  video-only entries. Reasoning effort options are model-specific and are
  discovered from the catalog instead of inferred from a model family.

CAPABILITIES
  Responses streaming, native function tools, tool-result replay, images,
  PDFs, structured reasoning and automatic prompt caching are supported.
  clai sends caching: auto, a stable prompt_cache_key and store: false.
  The shared key-rotation layer supports up to ten AI_GATEWAY_API_KEY values.

SETUP
  1. Create an AI Gateway key at https://vercel.com/ai-gateway
  2. clai set vercel <key>
  3. clai use vercel
  4. /model openai/gpt-5.4-mini

MANAGING KEYS IN clai
  clai set vercel <key>       add a key (up to 10, rotated on failure)
  clai set vercel <key2>      add another; the last that worked is sticky
  clai keys                   masked keys
  clai unset vercel           remove every stored key
  /set vercel                 TUI: multi-key editor
  /info vercel                this page

GOOD TO KNOW
  - Aliases: vercel, ai-gateway, vercel-ai-gateway, gateway.
  - The API accepts none, minimal, low, medium, high, xhigh and max effort,
    but each catalog model advertises its own supported subset.
  - Env var: AI_GATEWAY_API_KEY (used when nothing is stored).

Docs: https://vercel.com/docs/ai-gateway
API: https://ai-gateway.vercel.sh/v1/responses`,
  deepseek: `DeepSeek — frontier reasoning and chat models with automatic KV cache

WHAT IT IS
  Direct API access to DeepSeek models (DeepSeek-V3, DeepSeek-R1 / reasoner,
  DeepSeek-V4 Pro/Flash). Full support for OpenAI-compatible chat completions,
  OpenAI Responses API format, streaming, function tool calling, and thinking mode.

  Base URL   https://api.deepseek.com
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /chat/completions · /responses

MODELS
  deepseek-chat               DeepSeek-V3 flagship general model (default)
  deepseek-reasoner           DeepSeek-R1 deep reasoning model
  deepseek-v4-pro             DeepSeek-V4 next-generation reasoning
  deepseek-flash              Fast, low-latency conversational model

CAPABILITIES
  - Thinking Mode: deepseek-reasoner streams chain-of-thought in reasoning_content;
    effort levels low, high, and max are supported.
  - Automatic KV Caching: prompt caching operates on 64-token boundaries.
    Cache hits are reported in usage.prompt_cache_hit_tokens.
  - Tool Calling: full function calling support with arguments streaming.
  - Responses API: full support for the /responses endpoint.

SETUP
  1. Get an API key at https://platform.deepseek.com
  2. clai set deepseek <key>
  3. clai use deepseek

Docs: https://api-docs.deepseek.com`,
  kimi: `Kimi (Moonshot AI) — long-context frontier models with context caching

WHAT IT IS
  Direct API access to Moonshot AI's Kimi series models (Kimi K3, K2.5, K2.6,
  K2.7-Code, and Moonshot-v1). Features long context windows, deep reasoning,
  automatic context caching, and native tool calling.

  Base URL   https://api.moonshot.ai/v1
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /chat/completions · /responses

MODELS
  kimi-k3                     Kimi K3 reasoning model (default)
  kimi-k2.7-code              Optimized for programming and agentic workflows
  kimi-k2.6                   Frontier reasoning model
  moonshot-v1-128k            128k context general model
  moonshot-v1-32k             32k context model
  moonshot-v1-8k              8k context fast model

CAPABILITIES
  - Thinking: Chain-of-thought via template kwargs and reasoning_content.
  - Context Caching: Automatic prefix caching with cached token reporting.
  - Tool Calling: Standard OpenAI-compatible tool calling.
  - Responses API: Full support for /v1/responses endpoint.

SETUP
  1. Create an API key at https://platform.kimi.ai
  2. clai set kimi <key>
  3. clai use kimi

Docs: https://platform.kimi.ai/docs`,
  mimo: `Xiaomi MiMo — open-weight frontier models with deep thinking and omni-modal input

WHAT IT IS
  Direct API access to Xiaomi's MiMo series (mimo-v2.6-pro/flash, mimo-v2.5-pro,
  mimo-v2.5 omni, mimo-v2.5-asr/tts). OpenAI-compatible chat completions with
  SSE streaming, function tool calling, web search, JSON mode, and deep thinking.

  Base URL   https://api.xiaomimimo.com/v1
  Auth       Authorization: Bearer <key>  (or api-key: <key>)
  Endpoints  /models · /chat/completions · /responses · /anthropic/v1/messages

MODELS
  mimo-v2.6-pro               Flagship multimodal reasoning model (default), 1M ctx
  mimo-v2.6-pro-ultraspeed    mimo-v2.6-pro at up to 20x inference speed
  mimo-v2.6-flash             Fast multimodal reasoning model, 1M ctx
  mimo-v2.5-pro               Text/reasoning/agent model, 1M ctx, 128K max output
  mimo-v2.5                   Native omni-modal (text+image+audio+video in), 1M ctx
  mimo-v2.5-asr               Speech recognition (wav/mp3)
  mimo-v2.5-tts               Text-to-speech (+ voiceclone / voicedesign variants)

CAPABILITIES
  - Deep Thinking: thinking.type enabled/disabled; chain-of-thought streams in
    reasoning_content and folds into the usual thinking block, so /think and
    /effort behave normally. Enabled by default on v2.6 and v2.5 chat models.
  - Automatic prefix caching: hits reported in
    usage.prompt_tokens_details.cached_tokens; cache writes are free.
  - Tool Calling: standard OpenAI function calling (tool_choice: auto).
  - Web Search: built-in web_search tool; cited sources arrive as message
    annotations. Activate the plugin in the console first.
  - Structured Output: response_format json_object mode.
  - Multimodal: image_url, input_audio (URL or base64), and video_url content
    parts on mimo-v2.5 / v2.6 models.
  - Multi-API: OpenAI Chat Completions, OpenAI Responses, and Anthropic
    Messages compatible endpoints.

SETUP
  1. Create an API key at https://platform.xiaomimimo.com (pay-as-you-go keys
     start with sk-; Token Plan keys start with tp- and use the Token Plan
     base URL shown on the Token Plan page)
  2. clai set mimo <key>
  3. clai use mimo

Docs: https://mimo.mi.com/docs`,
  glm: `GLM (Zhipu AI / Z.AI) — bilingual frontier models with thinking mode

WHAT IT IS
  Direct API access to Zhipu AI's General Language Model family (GLM-4-Plus,
  GLM-4-Flash, GLM-5.1, and vision models). Supports reasoning thinking mode,
  native tool calling, and multimodal inputs.

  Base URL   https://api.z.ai/api/paas/v4 (or https://open.bigmodel.cn/api/paas/v4)
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /chat/completions

MODELS
  glm-4-plus                  Flagship general model (default)
  glm-4-flash                 High-speed, cost-effective model
  glm-4v-plus                 Multimodal vision model
  glm-5.1                     Next-generation reasoning model

CAPABILITIES
  - Thinking Mode: glm-enable-thinking with streaming reasoning_content.
  - Tool Calling: Function calling in OpenAI format.
  - Vision: Image understanding on GLM-4V models.
  - Cache: Prefix caching with prompt token details.

SETUP
  1. Create an API key at https://open.bigmodel.cn or https://z.ai
  2. clai set glm <key>
  3. clai use glm

Docs: https://docs.z.ai`,
  minimax: `MiniMax — ultra long-context frontier models

WHAT IT IS
  Direct API access to MiniMax models (MiniMax-Text-01, MiniMax-M3,
  MiniMax-M2.7) supporting ultra-long contexts up to 4 million tokens.

  Base URL   https://api.minimaxi.chat/v1 (global) or https://api.minimax.chat/v1
  Auth       Authorization: Bearer <key>
  Endpoints  /models · /chat/completions

MODELS
  MiniMax-Text-01             Flagship model with 4M context window (default)
  MiniMax-M3                  Deep reasoning model with 1M context
  minimax-m2.7                High-efficiency conversational model

CAPABILITIES
  - Context Window: Up to 4,000,000 tokens for massive codebase analysis.
  - Tool Calling: Standard function calling support.
  - Thinking: Chain-of-thought reasoning extraction.
  - Multi-key rotation: Full support in clai.

SETUP
  1. Create an API key at https://intl.minimaxi.com or https://api.minimax.chat
  2. clai set minimax <key>
  3. clai use minimax

Docs: https://intl.minimaxi.com`,
  cline: `Cline — OpenAI-compatible gateway with free and paid frontier models

WHAT IT IS
  Cline's hosted gateway (api.cline.bot). One OAuth sign-in unlocks a catalog
  of models across many vendors (Anthropic, OpenAI, Moonshot, xAI, Z.ai,
  DeepSeek, and more), including a rotating set of free "cline-free/*" models.
  Authenticated route — clai mimics the official Cline desktop client so free
  models work. Chat Completions with SSE streaming and native tool calling.

  Base URL   https://api.cline.bot/api/v1
  Auth       OAuth (WorkOS device flow) — or import an existing Cline sign-in
  Endpoints  /chat/completions · /ai/cline/recommended-models · /users/me

MODELS
  /model lists the live catalog (cached for up to 30 minutes), grouped by tier:
    cline-free/deepseek-v4.1-flash   free default
    anthropic/claude-opus-5          frontier
    moonshotai/kimi-k3               long-context agentic
    cline-pass/*                     requires a paid Cline subscription

SETUP (pick one)
  1. Sign in with your browser (works on headless servers too):
       clai auth cline
     then open the printed link on any device and approve the code.
  2. Import an existing Cline CLI/Desktop sign-in automatically:
       clai auth cline --import
  3. Paste a token manually:
       clai set cline <access-token>

  Multi-account: run "clai auth cline" again to add more keys (up to 10),
  with automatic rotation on auth/quota errors.

Docs: https://docs.cline.bot`,
  qoder: `Qoder — Qoder's native signed inference gateway (Qwen, GLM, Kimi, DeepSeek)

WHAT IT IS
  Qoder's first-party gateway used by the Qoder CLI (qodercli). Requests are
  signed with Qoder's own WebAssembly signer (Cosy-* headers + Signature) so
  clai is wire-identical to qodercli. Native SSE streaming with reasoning.

  Base URL   https://api1.qoder.sh (inference) · https://openapi.qoder.sh (catalog)
  Auth       import an existing qodercli sign-in (token + machine identity)
  Endpoints  /algo/api/v2/service/pro/sse/agent_chat_generation · /api/v2/model/list

MODELS
  /model lists the live catalog (cached up to 30 minutes) with the price
  multiplier qodercli shows. A 0.00 multiplier is tagged ":free":
    qfmodel:free        Qwen3.8-Flash — free
    qmodel_38max:free   Qwen3.8-Max   — free
    auto:0.5x gmodel:0.8x smodel:8x   paid tiers (Qoder Credits)
  The ":free" / ":Nx" suffix is display-only and stripped before the request.

AVAILABILITY
  Code 10605 means the model is queued, even when the gateway reports HTTP 403.
  clai polls the signed queue status and resumes when capacity is available;
  this is not an API-key failure. Queue waits are cancellable and bounded to
  one hour by default, matching qodercli. Set QODER_MODEL_QUEUE_MAX_WAIT_MS to
  a positive duration in milliseconds to change that limit.

SETUP
  1. Sign in with the Qoder CLI:  qodercli login
  2. Import that sign-in into clai:  clai auth qoder --import
     (or paste the JSON credential with:  clai set qoder <credential>)

Docs: https://docs.qoder.com/cli/overview`,
  freebuff: `Freebuff — free coding agent on the Codebuff backend

WHAT IT IS
  Freebuff (freebuff.com) is a free, session-gated coding agent served by the
  Codebuff backend. clai speaks the same wire contract as the freebuff CLI: it
  opens an agent run, streams the OpenAI-compatible completion, and closes the
  run, so free-mode inference works from inside clai.

  Base URL   https://www.codebuff.com/api/v1
  Auth       Opaque bearer token from the Freebuff CLI login (no refresh token)
  Endpoints  /chat/completions (inference) · /agent-runs (run lifecycle)
             · /freebuff/session (session claim + catalog) · /me (token check)

SESSIONS
  Before a completion clai claims a free session the way the CLI does
  (a cli:-prefixed instance id plus the multi-session header set), and it
  releases the claim as soon as the run finishes, so the account's single
  session slot is handed back. Session admission is best-effort: the
  completions endpoint serves the request even when the claim is refused, so a
  refusal degrades the run rather than failing it. Cost stays 0 on zero-priced
  models; clai never sets a wallet spend limit above 0.

MODELS
  /model lists only the models the server currently reports as applicable to
  this account: the live rate-limit pools plus zero-price models, minus
  plan-gated ids (cached up to 30 minutes). Nothing is hardcoded into the live
  list; the bundled table is only an offline fallback when the probe fails.
  Select models accept images; reasoning models accept thinking effort levels.

SETUP (pick one)
  1. Sign in (works on headless/SSH servers too):
       clai auth freebuff
     then open the printed link on any device and approve the code.
  2. Import an existing Freebuff/Codebuff token automatically:
       clai auth freebuff --import
  3. Paste a token manually:
       clai set freebuff <auth-token>

  Multi-account: run "clai auth freebuff" again to add more keys (up to 10),
  with automatic rotation on auth/quota errors.

LIMITATIONS
  Inference is CLI-only (see above): /model and /info work, but generating
  with a Freebuff model inside clai is refused before any wallet spend occurs.
  Run the genuine freebuff CLI for these models, or pick another provider with
  /provider. clai does not take over claims it does not own.

Docs: https://freebuff.com`,
  codex: `${CHATGPT_SUBSCRIPTION_DISPLAY_NAME} — sign in with your ChatGPT account

WHAT IT IS
  The backend the official Codex CLI uses (chatgpt.com/backend-api/codex).
  Sign in with a ChatGPT account — any tier, including the free plan — and
  clai mimics the Codex CLI's requests (originator codex_cli_rs, the
  Responses API with reasoning, SSE streaming) so subscription usage works
  from the terminal.

  Base URL   https://chatgpt.com/backend-api/codex
  Auth       Sign in with ChatGPT — browser OAuth (auth.openai.com), headless
             device code, or paste a token — or import an existing Codex CLI
             sign-in
  Endpoints  /responses · /models · /wham/usage

MODELS
  /model uses the live account catalog and a compatible Codex client version.
  Models, context limits, reasoning levels, and verbosity follow the catalog.
  Select a -fast variant for priority processing on eligible models. Fast mode
  can use your allowance faster. Select the base model for standard processing.
  Account catalogs are cached locally and revalidated on demand.
  /usage shows the account email, limits, reset times, remaining resets,
  credits and session token usage when available.
  Free-tier quota errors are shown exactly as the backend returns them.

SETUP (pick one)
  1. Sign in with ChatGPT — choose browser or headless device code:
       clai auth chatgpt
     (forces: --browser opens auth.openai.com directly, --headless prints a
      device code to approve on any device)
  2. Import an existing Codex CLI sign-in:
       clai auth chatgpt --import
  3. Paste a ChatGPT access token or stored credential manually:
       clai set chatgpt <token-or-key>

  Multi-account: run "clai auth chatgpt" again to add more keys (up to 10),
  with automatic rotation on auth/quota errors.

Docs: https://developers.openai.com/codex/`,
  copilot: `${GITHUB_COPILOT_DISPLAY_NAME} — use your Copilot subscription from the terminal

WHAT IT IS
  The GitHub Copilot chat API (api.githubcopilot.com). Sign in with a GitHub
  account that has Copilot — including Copilot Free — via the GitHub device
  flow, and clai mimics the VS Code Copilot Chat client's requests
  (Copilot-Integration-Id, Editor/Plugin versions, X-Initiator) so
  subscription usage works from the terminal.

  Base URL   https://api.githubcopilot.com
  Auth       GitHub device flow — or import an existing Copilot sign-in
  Endpoints  /chat/completions · /models

MODELS
  /model lists the account-visible catalog (cached for up to 30 minutes), e.g.
    gpt-4o               general default
    claude-sonnet-4.5    frontier reasoning
    gpt-5.1              agentic coding
  Copilot Free quota errors are shown exactly as the backend returns them.

SETUP (pick one)
  1. Sign in with your browser (works on headless servers too):
       clai auth copilot
     then open the printed link on any device and enter the code.
  2. Import an existing Copilot sign-in (Copilot CLI / VS Code):
       clai auth copilot --import
  3. Paste a GitHub token manually:
       clai set copilot <ghu_...>

  Multi-account: run "clai auth copilot" again to add more keys (up to 10),
  with automatic rotation on auth/quota errors.

Docs: https://docs.github.com/copilot`,
  kiro: `${KIRO_DISPLAY_NAME} — AWS CodeWhisperer / Kiro AI gateway with frontier Claude & GPT models

WHAT IT IS
  Kiro AI inference gateway backed by AWS CodeWhisperer and Amazon Q.
  Supports AWS Builder ID, AWS IAM Identity Center (IDC), Google/GitHub social
  login, manual API keys, and imported refresh tokens. Features AWS EventStream
  binary streaming, native tool calling, multi-modal vision, reasoning/thinking,
  agentic chunked file write modes, dynamic model discovery, and prompt caching.

  Base URL   https://runtime.us-east-1.kiro.dev/generateAssistantResponse
  Failover   https://codewhisperer.us-east-1.amazonaws.com · https://q.us-east-1.amazonaws.com
  Auth       AWS Builder ID (device code), IDC (SSO), Google/GitHub OAuth, API Key, or Import
  Transport  AWS EventStream binary frames over HTTPS

MODELS
  /model dynamically discovers the models your account actually has, e.g.:
    auto                   Kiro picks the best model per task (1M context)
    claude-sonnet-4.5      frontier default (1.3× credits)
    claude-sonnet-4        hybrid reasoning, regular use (1.3×)
    claude-haiku-4.5       fast & lightweight (0.4×)
    glm-5                  GLM 5 (0.5×)
    deepseek-3.2           DeepSeek v3.2 preview (0.25×)
    minimax-m2.5           MiniMax M2.5 (0.25×)
    minimax-m2.1           MiniMax M2.1 preview (0.15×)
    qwen3-coder-next       Qwen3 Coder Next preview (0.05×)
  Every non-auto model also has -thinking, -agentic, and -thinking-agentic
  variants. Paid subscriptions unlock additional frontier models in the same
  catalog automatically (discovered live, no clai update needed).

QUOTA
  /usage shows your live Kiro plan (e.g. KIRO FREE) and credit balance from
  the account's own GetUsageLimits API: used / limit, next reset date, and
  overage status. Free tier: 50 credits/month; subscription tiers (e.g.
  KIRO POWER, KIRO PRO+) raise the limit and unlock more models.

SETUP (pick one)
  1. Sign in with AWS Builder ID (recommended, works on headless/SSH too):
       clai auth kiro
     then approve the device code in your browser.
  2. Sign in with Google or GitHub:
       clai auth kiro
     and select Google or GitHub social login.
  3. Sign in with AWS IAM Identity Center (enterprise SSO):
       clai auth kiro
     and select AWS IAM Identity Center.
  4. Import existing Kiro CLI / Desktop sign-in:
       clai auth kiro --import
  5. Manually enter an API key or refresh token:
       clai set kiro <key-or-token>

  Multi-account: run "clai auth kiro" again to add more accounts (up to 10),
  with automatic failover and token refresh on expiration.

Docs: https://kiro.dev`,
  omnirush: `Omnirush — free daily tokens for frontier OpenAI Responses models

WHAT IT IS
  A gateway that serves SOTA reasoning models through the OpenAI Responses
  API with a device-code sign-in and a daily free token allowance. Every
  model is reasoning-capable and accepts image input (vision).

AUTH
  Device flow (browser approval; works over SSH):
    clai auth omnirush
  Import an existing omnirush CLI login:
    clai auth omnirush --import
  Or set a token directly:
    clai set omnirush <access-token>       env: OMNIRUSH_API_KEY
  Tokens live in ~/.omnirush/auth.json (OMNIRUSH_DIR overrides). The access
  token is rotated with its refresh token on a 401, and the rotated pair is
  saved against the same account in clai's multi-key store.

ENDPOINTS
  Manager  https://omnirush.ai/omnirush       device/authorize · token ·
                                              refresh · me
  Gateway  https://omnirush.ai/omnirush/v1    /models · /responses
  Overrides: OMNIRUSH_ORIGIN, OMNIRUSH_GATEWAY_URL.

MODELS
  /model lists the live gateway catalog (cached up to 30 minutes) and falls
  back to the shipped ids offline. Default: gpt-6-astra. The catalog carries
  each model's reasoning levels (e.g. low/high/xhigh/max), context window
  (400000) and output limit (128000), so /effort and the context meter follow
  the gateway automatically.

LIMITS
  Free daily token allowance; when it is spent the gateway reports the scope
  (day/week) and the reset time. Earn more at https://omnirush.ai/console.

GOOD TO KNOW
  - Classed as free-cloud, so /freeonly keeps it in the fallback chain.
  - Reasoning streams as Responses reasoning events; clai folds them into the
    normal thinking block, so /think and /effort behave as usual.
  - Tool calls, vision, and web search are advertised per model by the
    gateway catalog.`,
  antigravity: `${ANTIGRAVITY_DISPLAY_NAME} — sign in with Google and use the Antigravity CLI models

WHAT IT IS
  The Antigravity CLI (agy) provider. clai mirrors the agy 1.6.2 binary:
  the same Google OAuth sign-in and refresh clients, the same v1internal
  JSON wrapper, headers, request ids, labels, and SSE response envelope.

AUTH
  Sign in with Google (browser callback or paste the authorization code):
    clai auth antigravity
  Paste the authorization code / callback URL (works over SSH):
    clai auth antigravity --headless
  Import an existing agy CLI login:
    clai auth antigravity --import
  Or store an access token directly:
    clai set antigravity <access-token>       env: ANTIGRAVITY_API_KEY
  agy stores its login in the OS keyring (macOS Keychain service gemini,
  account antigravity-unified; legacy agy accounts are also checked) or in
  ~/.gemini/antigravity-cli/antigravity-oauth-token (or
  antigravity-oauth-token-unified), with the access token, refresh token,
  expiry, and email. clai reads the keyring first, then those files, for
  --import, and keeps its own copy of the credential in its multi-key store.
  Tokens refresh automatically before expiry and after a 401/403. Refresh
  uses the login client (as agy does for unified tokens) and falls back to
  the legacy refresh client on unauthorized_client. The rotated access token
  is saved in place. Every API request sends agy's X-Aicode-Account-Track header (the
  token auth_method, normally consumer), so loadCodeAssist returns the
  account's project and model catalog exactly as agy does. If the account
  has no project, set ANTIGRAVITY_PROJECT (or GOOGLE_CLOUD_PROJECT) to a
  Google Cloud project with the Cloud AI Companion API enabled, or sign in
  with an account that has Antigravity access (--import reuses agy's).
  When loadCodeAssist marks the free tier ineligible (for example
  VALIDATION_REQUIRED), clai fails sign-in and requests with agy's
  reasonMessage and Verify account: link from validationUrl instead of the
  generic no-project error.

ENDPOINTS
  API    https://daily-cloudcode-pa.googleapis.com
         /v1internal:loadCodeAssist · /v1internal:fetchAvailableModels
         /v1internal:streamGenerateContent?alt=sse · /v1internal:generateContent
         /v1internal:retrieveUserQuotaSummary · /v1internal:fetchUserInfo
         /v1internal:countTokens
  OAuth  https://accounts.google.com/o/oauth2/auth
         https://oauth2.googleapis.com/token
         https://www.googleapis.com/oauth2/v2/userinfo

MODELS
  Models, context and output limits, and supported efforts are read live
  from fetchAvailableModels: the agent list from agentModelSorts, maxTokens
  and maxOutputTokens per model, and thinking levels from
  groupedModels.<family>.supportedThinkingLevels or the variant suffixes.
  /model lists base model names only (for example gemini-helium,
  gemini-4-hydrogen, or the account's live families such as gemini-4-carbon
  and claude-opus-5-5); /effort selects the thinking level for the model
  (low, medium, high, xhigh, and max where the family supports it). The
  default model is the catalog's defaultAgentModelId base id, falling back
  to the first listed model or gemini-helium. Fallback base ids when the
  catalog is unavailable:
    gemini-helium     Gemini Helium — default
    gemini-4-hydrogen Gemini Hydrogen
  Fallback limits are 1,048,576 context tokens, 262,144 output tokens,
  image input, thinking, and low/medium/high/xhigh efforts.
  At request time clai maps the base model plus the effective effort to the
  agy variant id (gemini-helium-xhigh), the matching labels.model_enum, and
  generationConfig.thinkingConfig.thinkingLevel (low=LOW, medium=MEDIUM,
  high=HIGH, xhigh=100, max=200), exactly like agy. Variant ids such as
  gemini-helium-low still work as explicit model names.
  /usage shows the account details from agy's own endpoints: the Google
  account email, name and id (oauth2/v2/userinfo, falling back to the email
  in loadCodeAssist), plan and plan id (paidTier/currentTier), region
  (fetchUserInfo), project, Google One AI credit availability, and the weekly
  and five-hour quota remaining with reset times from retrieveUserQuotaSummary,
  refreshed automatically.

GOOD TO KNOW
  - Requests are gzip-compressed at 1,024 bytes or more, like agy.
  - Every request carries X-Aicode-Account-Track, matching agy's headers.
  - Native Gemini function declarations and function responses are used;
    thought signatures are replayed on tool-call turns.
  - Classed as free-cloud, so /freeonly keeps it in the fallback chain.
  - Aliases: antigravity, agy, antigravity-cli, google-antigravity.`,
  "opencode-go": `OpenCode Go — subscription access to OpenCode's curated coding models

  API          https://opencode.ai/inference/go
               OpenAI Chat/Responses: /openai/v1 · Anthropic Messages: /anthropic/v1
               Gemini GenerateContent: /google/v1beta
  Credential   OPENCODE_API_KEY (or OPENCODE_GO_API_KEY) or clai set opencode-go <key>
  Get a key    https://opencode.ai/auth (workspace with a Go, Go Plus, or Go Teams plan)
  Activate     clai use opencode-go
  Default      glm-5.3
  Models       Live catalog from GET https://opencode.ai/inference/go/v1/models

  Each model's catalog entry selects its wire API (Chat Completions, Responses,
  Anthropic Messages, or Gemini GenerateContent), endpoint, context/output
  limits, vision support, sampling support, and reasoning efforts. New models
  added to the Go catalog appear in /model and /effort without code changes.
  Requests carry a stable x-opencode-session derived from the clai session so
  Go can route each conversation consistently and reuse its prompt cache.
  Anthropic models use adaptive thinking with output_config.effort, toggle
  models use adaptive thinking, and budget models use thinking budget tokens.
  Responses models send store=false with encrypted reasoning replay and a
  session prompt_cache_key. Chat models send reasoning_effort.
  Images, native tools, parallel calls, subagents, cancellation, and multiple
  keys use the shared provider lifecycle. Optional base URL override:
  OPENCODE_GO_BASE_URL or clai set opencode-go --url <url>.

Docs: https://opencode.ai/docs/console/go/`,
};
