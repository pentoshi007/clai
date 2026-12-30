import chalk from "chalk";
import { askChoice, askLine, askSecret } from "../noninteractive/readline-prompts.js";
import { prefetchProviderCatalog } from "../llm/catalog-prefetch.js";
import { usesCustomAuth, usesLiveCatalog } from "../llm/custom-profile-resolver.js";
import { modelCatalogFacts } from "../llm/capabilities.js";
import { CATALOG_DEFAULT, gateways, isGateway } from "../llm/gateways/registry.js";
import { isGrokProvider } from "../llm/grok-family.js";
import { getProvider, pingProvider } from "../llm/router.js";
import { brandHex } from "../ui-core/rendering/theme.js";
import { getDefaultIdentity } from "../store/config.js";
import {
  assertProvider,
  maskSecret,
  normalizeEndpointUrl,
} from "../llm/provider.js";
import {
  appendProviderEndpoint,
  getActiveProviderEndpoint,
  getConfig,
  getProviderEndpoints,
  getProviderModel,
  providerUsesEndpoints,
  setDefaultProvider,
  setProviderEndpoints,
  updateConfig,
} from "../store/config.js";
import {
  appendProviderKey,
  envValue,
  getFallbackKeysPath,
  getProviderKeys,
  getProviderSecret,
  listProviderStatuses,
  type ProviderKeyMetadata,
  unsetProviderSecret,
} from "../store/keys.js";
import {
  importExistingClineAuth,
  pollClineDeviceAuth,
  startClineDeviceAuth,
} from "../llm/cline-auth.js";
export { authQoder } from "./qoder.js";
export { authSupergrok } from "./supergrok.js";
export { authAntigravity } from "./antigravity.js";
import type { ClineOAuthTokens } from "../llm/cline-auth.js";
import {
  antigravityCredentialMetadata,
  storeAntigravityCredential,
} from "../llm/antigravity/antigravity-auth.js";
import { resolveAntigravityCredentialInteractive } from "./antigravity.js";
import { signInSupergrokInteractive } from "./supergrok.js";
import {
  importExistingOmnirushAuth,
  pollOmnirushDeviceAuth,
  startOmnirushDeviceAuth,
} from "../llm/omnirush-auth.js";
import type { OmnirushOAuthTokens } from "../llm/omnirush-auth.js";
import {
  codexKeyFromAccessToken,
  encodeCodexKey,
  importExistingCodexKey,
  pollCodexDeviceAuth,
  startCodexBrowserAuth,
  startCodexDeviceAuth,
} from "../llm/codex-auth.js";
import type { CodexCredential } from "../llm/codex-auth.js";
import { openSystemBrowser } from "../mcp/auth/loopback.js";
import {
  importExistingCopilotKey,
  pollCopilotDeviceAuth,
  startCopilotDeviceAuth,
} from "../llm/copilot-auth.js";
import {
  encodeKiroKey,
  importExistingKiroAuth,
  pollKiroDeviceAuth,
  startKiroDeviceAuth,
  startKiroSocialAuth,
  exchangeKiroSocialCode,
  createKiroCliAuthorizationFlow,
  exchangeKiroPortalCode,
  listenForKiroCliCallback,
  parseKiroCliCallback,
  isHeadlessEnvironment,
} from "../llm/kiro-auth.js";
import type { KiroCliCallbackServer, KiroCredential } from "../llm/kiro-auth.js";
import {
  pollKiroSocialDeviceAuth,
  startKiroSocialDeviceAuth,
  type KiroSocialProvider,
} from "../llm/kiro-social-device.js";
import type { ProviderId } from "../types.js";
import {
  importExistingFreebuffToken,
  isFreebuffHeadless,
  pollFreebuffDeviceAuth,
  startFreebuffDeviceAuth,
  validateFreebuffToken,
} from "../llm/freebuff-auth.js";

export interface SetKeyOptions {
  fromEnv?: string | undefined;
  stdin?: boolean | undefined;
  url?: string | string[] | undefined;
  skipPing?: boolean | undefined;
}

function clineCredentialMetadata(tokens: ClineOAuthTokens) {
  return {
    ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
  };
}

function urlList(url: SetKeyOptions["url"]): string[] {
  if (!url) return [];
  return (Array.isArray(url) ? url : [url]).map((u) => u.trim()).filter(Boolean);
}

function addEndpoint(provider: ProviderId, raw: string): void {
  const url = normalizeEndpointUrl(raw, provider);
  const { endpoints, added } = appendProviderEndpoint(provider, url);
  const position = `#${endpoints.activeIndex + 1}/${endpoints.urls.length}`;
  const label = getProvider(provider).displayName;
  console.log(
    added
      ? `saved ${label} endpoint ${position} ${url}`
      : `${label} endpoint ${position} ${url} is now active`,
  );
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function promptForSecret(provider: ProviderId): Promise<string> {
  const message =
    provider === "modal"
      ? "Enter Modal proxy token as <token-id>:<token-secret> (input hidden, leave blank to cancel):"
      : `Enter API key for ${getProvider(provider).displayName} (input hidden, leave blank to cancel):`;
  const raw = await askSecret(message);
  return (raw ?? "").trim();
}

function invalidFormatHint(provider: ProviderId): string {
  if (provider === "gemini")
    return "Gemini keys usually start with AIza or AQ.";
  if (provider === "openrouter")
    return "OpenRouter keys usually start with sk-or-";
  if (provider === "openai") return "OpenAI keys usually start with sk- or sk-proj-";
  if (provider === "anthropic")
    return "Anthropic keys usually start with sk-ant-";
  if (provider === "nvidia")
    return "NVIDIA NIM keys usually start with nvapi-";
  if (provider === "agentrouter")
    return "AgentRouter keys usually start with sk- (issued at https://agentrouter.org/console/token)";
  if (provider === "constellation")
    return "Constellation Gate keys start with sk-gw- (create one at https://app.constellationgate.ai/)";
  if (provider === "aws-mantle")
    return "Mantle keys are alphanumeric with base64 characters (at least 8 characters)";
  if (provider === "bynara")
    return "Bynara keys usually start with sk_nry_ (at least 8 characters)";
  if (provider === "qwen-cloud")
    return "Qwen Cloud keys usually start with sk- (from https://home.qwencloud.com)";
  if (provider === "modal")
    return "Modal expects a proxy token pair as <token-id>:<token-secret> (wk-…:ws-…, from `modal workspace proxy-tokens create`)";
  if (provider === "lightning")
    return "Lightning AI keys are alphanumeric (from https://lightning.ai/lightning-ai/model-apis/models?showApiKey=true)";
  if (provider === "tokenharbor")
    return "Token Harbor keys start with thk_live_ (create one at https://tokenharbor.ai/dashboard/api-keys)";
  if (provider === "refuseless")
    return "Refuseless keys are issued in the Refuseless console (https://docs.refuseless.com/quickstart)";
  if (provider === "unrestricted")
    return "Unrestricted keys start with unr_sk_ (create one at https://unrestricted.sh)";
  if (provider === "unaligned")
    return "Unaligned keys start with sk-unal- (create one under Dashboard → API keys at https://unaligned.pw)";
  if (provider === "respan")
    return "Respan keys are created with Gateway enabled at https://platform.respan.ai/platform/gateway/api-keys";
  if (provider === "silkcompute")
    return "Silk Compute keys start with sk- (create one at https://platform.silkcompute.com/api-keys)";
  if (provider === "tokenrouter")
    return "TokenRouter keys usually start with sk- (create one under My Account → API Keys)";
  if (provider === "meta")
    return "Meta Model API keys are alphanumeric (issued in your Meta Model API dashboard, MODEL_API_KEY)";
  if (provider === "orcarouter")
    return "OrcaRouter keys usually start with sk- (create one at https://www.orcarouter.ai/console)";
  if (provider === "merge-gateway")
    return "Merge Gateway keys start with mg_ (create one at https://gateway.merge.dev)";
  if (provider === "explabs")
    return "Experiential Labs keys start with xpl_ (mint one at https://platform.experientiallabs.ai/settings/api-keys)";
  if (provider === "vercel")
    return "Vercel AI Gateway keys are issued by Vercel (AI_GATEWAY_API_KEY)";
  if (provider === "deepseek")
    return "DeepSeek keys start with sk- (from https://platform.deepseek.com)";
  if (provider === "grok")
    return "Grok API keys are issued in the xAI Console (https://console.x.ai/)";
  if (provider === "mistral")
    return "Mistral API keys are issued in Mistral Studio (https://console.mistral.ai/api-keys)";
  if (provider === "kimi")
    return "Kimi keys start with sk- (from https://platform.kimi.ai)";
  if (provider === "mimo")
    return "Xiaomi MiMo keys start with sk- (or tp- for Token Plan) from https://platform.xiaomimimo.com";
  if (provider === "glm")
    return "GLM keys are alphanumeric or id.secret (from https://open.bigmodel.cn or https://z.ai)";
  if (provider === "minimax")
    return "MiniMax keys are alphanumeric (from https://intl.minimaxi.com or https://api.minimax.chat)";
  if (isGateway(provider)) return `Use your ${gateways[provider].displayName} API key (${gateways[provider].envVar})`;
  if (provider === "opencode-go")
    return "OpenCode Go keys start with oc_sk_ (create one at https://opencode.ai/auth)";
  if (provider === "antigravity")
    return "Antigravity uses Google sign-in — run `clai auth antigravity` (or --import to reuse an agy login)";
  if (provider === "freebuff")
    return "Freebuff uses browser sign-in — run `clai auth freebuff` (or import with --import)";
  if (provider === "codex")
    return "Chatgpt Subscription uses ChatGPT sign-in — run `clai auth chatgpt` (or import with --import)";
  if (provider === "supergrok")
    return "Grok subscriptions use browser sign-in — run `clai auth supergrok` (xAI API keys belong to the grok provider)";
  if (provider === "copilot")
    return "Github Copilot uses GitHub sign-in — run `clai auth copilot` (or import with --import)";
  if (provider === "kiro")
    return "Kiro AI uses AWS Builder ID or social sign-in — run `clai auth kiro` (or import with --import)";
  return "Ollama expects a URL such as http://localhost:11434";
}

export async function setProviderKey(
  providerValue: string,
  keyArg: string | undefined,
  options: SetKeyOptions,
): Promise<void> {
  
  if (
    providerValue === "brave" ||
    providerValue === "tavily" ||
    providerValue === "duckduckgo" ||
    providerValue === "exa"
  ) {
    const { setSearchProviderKey } = await import("./search-providers.js");
    const opts: { fromEnv?: string; stdin?: boolean } = {};
    if (options.fromEnv !== undefined) opts.fromEnv = options.fromEnv;
    if (options.stdin !== undefined) opts.stdin = options.stdin;
    await setSearchProviderKey(providerValue, keyArg, opts);
    return;
  }

  const provider = assertProvider(providerValue);
  const providerImpl = getProvider(provider);
  const label = providerImpl.displayName;

  const urls = urlList(options.url);
  if (providerUsesEndpoints(provider) && urls.length > 0) {
    for (const url of urls) addEndpoint(provider, url);
    if (!keyArg && !options.fromEnv && !options.stdin) return;
  }

  let secret = providerUsesEndpoints(provider) ? keyArg : (urls[0] ?? keyArg);
  let credentialMetadata: ProviderKeyMetadata | undefined;
  if (options.fromEnv) {
    secret = process.env[options.fromEnv];
    if (!secret)
      throw new Error(
        `Environment variable ${options.fromEnv} is empty or missing`,
      );
  }
  if (options.stdin) {
    secret = await readStdin();
  }
  if (!secret && provider === "cline" && !options.fromEnv) {
    const tokens = await resolveClineTokensInteractive();
    if (!tokens) {
      console.log("cancelled");
      return;
    }
    secret = tokens.accessToken;
    credentialMetadata = clineCredentialMetadata(tokens);
  }
  if (!secret && provider === "codex" && !options.fromEnv) {
    const credential = await resolveCodexCredentialInteractive();
    if (!credential) {
      console.log("cancelled");
      return;
    }
    secret = encodeCodexKey(credential);
  }
  if (!secret && provider === "copilot" && !options.fromEnv) {
    const token = await resolveCopilotCredentialInteractive();
    if (!token) {
      console.log("cancelled");
      return;
    }
    secret = token;
  }
  if (!secret && provider === "kiro" && !options.fromEnv) {
    const credential = await resolveKiroCredentialInteractive();
    if (!credential) {
      console.log("cancelled");
      return;
    }
    secret = encodeKiroKey(credential);
  }
  if (!secret && provider === "freebuff" && !options.fromEnv) {
    secret = await resolveFreebuffCredentialInteractive();
    if (!secret) {
      console.log("cancelled");
      return;
    }
  }
  if (!secret && provider === "supergrok" && !options.fromEnv) {
    if (!(await signInSupergrokInteractive())) console.log("cancelled");
    return;
  }
  if (!secret && provider === "antigravity" && !options.fromEnv) {
    const credential = await resolveAntigravityCredentialInteractive();
    if (!credential) {
      console.log("cancelled");
      return;
    }
    secret = credential.accessToken;
    credentialMetadata = antigravityCredentialMetadata(credential);
  }
  if (!secret) {
    secret = await promptForSecret(provider);
  }
  if (!secret) {
    console.log("cancelled");
    return;
  }

  secret = secret.trim();

  if (providerUsesEndpoints(provider) && /^https?:\/\//i.test(secret)) {
    addEndpoint(provider, secret);
    return;
  }

  if (!providerImpl.validateKey(secret)) {
    process.exitCode = 2;
    throw new Error(
      `Invalid ${label} format. ${invalidFormatHint(provider)}.`,
    );
  }

  const modalEndpointMissing =
    provider === "modal" && !getActiveProviderEndpoint("modal");

  if (!options.skipPing && !modalEndpointMissing) {
    try {
      await pingProvider(provider, secret, credentialMetadata?.authMethod);
    } catch (error) {
      process.exitCode = 4;
      console.warn(
        chalk.yellow(
          `Not saved: ping failed: ${error instanceof Error ? error.message : String(error)}. Re-run with --skip-ping to store it anyway.`,
        ),
      );
      return;
    }
  }

  if (provider === "ollama") {
    updateConfig({ ollamaHost: secret });
    setDefaultProvider(provider);
  } else {
    const storage = credentialMetadata
      ? provider === "antigravity"
        ? await storeAntigravityCredential({ accessToken: secret, ...credentialMetadata })
        : await appendProviderKey(provider, secret, credentialMetadata)
      : await appendProviderKey(provider, secret);
    if (storage === "fallback") {
      process.exitCode = 3;
      console.warn(
        chalk.yellow(
          `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
        ),
      );
    }
  }

  if (provider === "ollama") {
    console.log(`saved ollama ${secret}`);
  } else {
    const multi = await getProviderKeys(provider);
    const count = multi.source === "env" ? 1 : multi.keys.length;
    console.log(
      count > 1
        ? `added ${label} ${maskSecret(secret)} · ${count} keys total`
        : `saved ${label} ${maskSecret(secret)}`,
    );
  }

  if (modalEndpointMissing) {
    console.warn(
      chalk.yellow(
        "No Modal endpoint URL yet — the token was stored but requests will fail. " +
          "Add it with: clai set modal --url https://<workspace>--ep-<endpoint>.<region>.modal.direct",
      ),
    );
  }
}

export async function unsetProviderKey(
  providerValue: string,
  options: { url?: boolean | undefined } = {},
): Promise<void> {
  if (
    providerValue === "brave" ||
    providerValue === "tavily" ||
    providerValue === "duckduckgo" ||
    providerValue === "exa"
  ) {
    const { unsetSearchProviderKey } = await import("./search-providers.js");
    await unsetSearchProviderKey(providerValue);
    return;
  }
  const provider = assertProvider(providerValue);
  const label = getProvider(provider).displayName;
  if (options.url) {
    if (!providerUsesEndpoints(provider)) {
      console.log(`${label} has no endpoint URLs`);
      return;
    }
    const count = getProviderEndpoints(provider).urls.length;
    setProviderEndpoints(provider, []);
    console.log(
      count > 0
        ? `unset ${count} endpoint URL${count === 1 ? "" : "s"} for ${label}`
        : `${label} had no endpoint URLs`,
    );
    return;
  }
  const multi = await getProviderKeys(provider);
  const count = multi.source === "env" ? 0 : multi.keys.length;
  await unsetProviderSecret(provider);
  console.log(
    count > 1 ? `unset all ${count} keys for ${label}` : `unset ${label}`,
  );
}

export async function printProviderKeys(): Promise<void> {
  const config = getConfig();
  const statuses = await listProviderStatuses(config.defaultProvider);

  console.log(chalk.bold("LLM Providers:"));
  console.log(chalk.dim("  PROVIDER                            SOURCE    KEYS          MODEL"));

  for (const s of statuses) {
    const mark = s.configured ? chalk.green("✓") : chalk.red("✗");
    const tag = s.active ? chalk.hex(brandHex("dark", getDefaultIdentity()))(" ◀") : "";
    const count = s.keyCount ?? (s.maskedKey ? 1 : 0);
    const keySummary =
      s.provider === "ollama"
        ? s.note || "local"
        : s.provider === "free"
          ? s.note || "keyless"
          : count === 0
            ? "—"
            : count === 1
              ? s.maskedKey || "••••••••"
              : `${count} keys`;
    const source = (s.source === "missing" ? "no key" : s.source).padEnd(9);
    const name = getProvider(s.provider).displayName;
    console.log(
      `  ${mark} ${name.padEnd(34)} ${source} ${String(keySummary).padEnd(13)} ${s.model}${tag}`,
    );
    if (s.provider !== "ollama" && s.provider !== "free" && s.note) {
      console.log(chalk.dim(`      endpoint: ${s.note}`));
    }
    if (s.endpoints && s.endpoints.length > 1) {
      s.endpoints.forEach((url, i) => {
        const star = i === (s.activeEndpointIndex ?? 0) ? chalk.hex(brandHex("dark", getDefaultIdentity()))(" ★ active") : "";
        const disabled = s.disabledEndpoints?.includes(url)
          ? chalk.yellow(" (disabled)")
          : "";
        console.log(chalk.dim(`      (${i + 1}) ${url}`) + star + disabled);
      });
    }
    if (s.maskedKeys && s.maskedKeys.length > 1) {
      let activeIdx = 0;
      if (s.activeMaskedKey) {
        const found = s.maskedKeys.indexOf(s.activeMaskedKey);
        if (found >= 0) activeIdx = found;
      }
      s.maskedKeys.forEach((masked, i) => {
        const star = i === activeIdx ? chalk.hex(brandHex("dark", getDefaultIdentity()))(" ★ active") : "";
        const disabled = s.keyDisabled?.[i] === true ? chalk.yellow(" (disabled)") : "";
        console.log(`      [${i + 1}] ${masked}${star}${disabled}`);
      });
    }
  }

  console.log("");
  const { printSearchProviderKeys } = await import("./search-providers.js");
  await printSearchProviderKeys();
}

async function promptModalSetup(): Promise<boolean> {
  if (!getActiveProviderEndpoint("modal")) {
    if (!process.stdin.isTTY) return false;
    const raw = await askLine(
      "Modal endpoint URL (e.g. https://<workspace>--ep-kimi-k3.us-west.modal.direct, blank to cancel):",
    );
    const url = (raw ?? "").trim();
    if (!url) return false;
    addEndpoint("modal", url);
  }
  if ((await getProviderSecret("modal")).value || envValue("modal")) return true;
  if (!process.stdin.isTTY) return false;
  const entered = await promptForSecret("modal");
  if (!entered) return false;
  await setProviderKey("modal", entered, { skipPing: false });
  return Boolean((await getProviderSecret("modal")).value);
}

export async function ensureProviderConfigured(
  provider: ProviderId,
): Promise<void> {
  if (provider === "modal") {
    await promptModalSetup();
    return;
  }
  const secret = await getProviderSecret(provider);
  if (secret.value || envValue(provider) || usesCustomAuth(provider) || provider === "ollama" || provider === "free") {
    if (usesLiveCatalog(provider) || isGrokProvider(provider) || provider === "subq" || provider === "antigravity" || provider === "opencode-go") {
      await prefetchProviderCatalog(provider, { beforeTurn: true });
    }
    return;
  }
  if (!process.stdin.isTTY) return;
  if (provider === "supergrok") {
    await signInSupergrokInteractive();
    return;
  }
  if (provider === "antigravity") {
    const credential = await resolveAntigravityCredentialInteractive();
    if (!credential) return;
    await storeAntigravityCredential(credential);
    return;
  }
  const entered = await promptForSecret(provider);
  if (!entered) return;
  await setProviderKey(provider, entered, { skipPing: false });
}

export async function useProvider(providerValue: string): Promise<void> {
  const provider = assertProvider(providerValue);
  const label = getProvider(provider).displayName;
  if (provider === "modal") {
    if (!(await promptModalSetup())) {
      console.log("provider unchanged");
      return;
    }
    setDefaultProvider(provider);
    console.log(`now using ${label} · model=${getProviderModel(provider)}`);
    return;
  }
  const secret = await getProviderSecret(provider);
  if (!secret.value && !envValue(provider) && !usesCustomAuth(provider) && provider !== "ollama" && provider !== "free") {
    if (provider === "cline") {
      const tokens = await resolveClineTokensInteractive();
      if (!tokens) {
        console.log("provider unchanged");
        return;
      }
      await appendProviderKey(
        "cline",
        tokens.accessToken,
        clineCredentialMetadata(tokens),
      );
    } else if (provider === "codex") {
      const credential = await resolveCodexCredentialInteractive();
      if (!credential) {
        console.log("provider unchanged");
        return;
      }
      await appendProviderKey("codex", encodeCodexKey(credential));
    } else if (provider === "copilot") {
      const token = await resolveCopilotCredentialInteractive();
      if (!token) {
        console.log("provider unchanged");
        return;
      }
      await appendProviderKey("copilot", token);
    } else if (provider === "kiro") {
      const credential = await resolveKiroCredentialInteractive();
      if (!credential) {
        console.log("provider unchanged");
        return;
      }
      await appendProviderKey("kiro", encodeKiroKey(credential));
    } else if (provider === "freebuff") {
      const token = await resolveFreebuffCredentialInteractive();
      if (!token) {
        console.log("provider unchanged");
        return;
      }
      await appendProviderKey("freebuff", token);
    } else if (provider === "supergrok") {
      if (!(await signInSupergrokInteractive())) {
        console.log("provider unchanged");
        return;
      }
    } else if (provider === "antigravity") {
      const credential = await resolveAntigravityCredentialInteractive();
      if (!credential) {
        console.log("provider unchanged");
        return;
      }
      await storeAntigravityCredential(credential);
    } else {
      const entered = await promptForSecret(provider);
      if (!entered) {
        console.log("provider unchanged");
        return;
      }
      await setProviderKey(provider, entered, { skipPing: false });
    }
  }
  setDefaultProvider(provider);
  let model = getProviderModel(provider);
  if (isGateway(provider) && model === CATALOG_DEFAULT) {
    await prefetchProviderCatalog(provider);
    model = modelCatalogFacts(provider, model)?.canonicalModel ?? "automatic (catalog unavailable)";
  }
  console.log(`now using ${label} · model=${model}`);
}

async function resolveFreebuffTokenInteractive(options: {
  browser?: boolean | undefined;
  headless?: boolean | undefined;
} = {}): Promise<string> {
  if (options.browser && options.headless) {
    throw new Error("Choose either --browser or --headless, not both.");
  }
  const start = await startFreebuffDeviceAuth();
  console.log("To authenticate Freebuff:");
  console.log(`  Open this link on any device:
       ${start.loginUrl}
`);
  const headless = options.headless === true || (!options.browser && isFreebuffHeadless());
  if (!headless) {
    await openSystemBrowser(start.loginUrl).catch((error) => {
      const detail = error instanceof Error ? error.message : String(error);
      console.log(`Browser could not be opened (${detail}). Use the URL above.`);
    });
  } else {
    console.log("Complete sign-in in a browser, then return to this terminal.");
  }
  process.stderr.write("Waiting for Freebuff approval…\n");
  const result = await pollFreebuffDeviceAuth(start);
  return result.token;
}

export async function resolveFreebuffCredentialInteractive(): Promise<string> {
  return resolveFreebuffTokenInteractive();
}

export async function authFreebuff(
  providerValue: string,
  options: {
    import?: boolean | undefined;
    browser?: boolean | undefined;
    headless?: boolean | undefined;
  } = {},
): Promise<void> {
  const provider = assertProvider(providerValue);
  if (provider !== "freebuff") {
    throw new Error(
      `Browser sign-in is only supported for the Freebuff provider (got "${provider}").`,
    );
  }
  const imported = options.import ? await importExistingFreebuffToken() : undefined;
  if (options.import && !imported) {
    throw new Error(
      "No existing Freebuff login found. Run `clai auth freebuff` to sign in, or set CODEBUFF_API_KEY.",
    );
  }
  const token = imported?.token ?? await resolveFreebuffTokenInteractive(options);
  await validateFreebuffToken(token);
  const source = await appendProviderKey("freebuff", token);
  if (source === "fallback") {
    console.log(
      chalk.yellow(
        `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
      ),
    );
  }
  const multi = await getProviderKeys("freebuff");
  const origin = imported ? ` imported from ${imported.source}` : "";
  console.log(
    `authenticated Freebuff${origin} ${maskSecret(token)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
  );
}

export async function authCline(
  providerValue: string,
  options: { import?: boolean | undefined } = {},
): Promise<void> {
  const provider = assertProvider(providerValue);
  if (provider !== "cline") {
    throw new Error(
      `OAuth browser sign-in is only supported for the cline provider (got "${provider}"). Use \`clai set ${provider} <key>\` instead.`,
    );
  }

  if (options.import) {
    process.stderr.write("Looking for an existing Cline CLI/Desktop sign-in…\n");
    const tokens = await importExistingClineAuth();
    if (!tokens) {
      process.exitCode = 5;
      throw new Error(
        "No usable Cline credential found. Sign in with `clai auth cline` (no --import) or install Cline CLI/Desktop and log in first.",
      );
    }
    const token = tokens.accessToken;
    const storage = await appendProviderKey(
      "cline",
      token,
      clineCredentialMetadata(tokens),
    );
    if (storage === "fallback") {
      process.exitCode = 3;
      console.warn(
        chalk.yellow(
          `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
        ),
      );
    }
    const multi = await getProviderKeys("cline");
    console.log(
      `imported cline ${maskSecret(token)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
    );
    return;
  }

  const tokens = await resolveClineTokensInteractive();
  if (!tokens) {
    process.exitCode = 5;
    throw new Error("Cline authentication failed or was cancelled.");
  }
  const token = tokens.accessToken;
  const storage = await appendProviderKey(
    "cline",
    token,
    clineCredentialMetadata(tokens),
  );
  if (storage === "fallback") {
    process.exitCode = 3;
    console.warn(
      chalk.yellow(
        `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
      ),
    );
  }
  const multi = await getProviderKeys("cline");
  console.log(
    `authenticated cline ${maskSecret(token)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
  );
}

export async function resolveClineTokensInteractive(): Promise<
  ClineOAuthTokens | undefined
> {
  const start = await startClineDeviceAuth();
  console.log("To authenticate Cline:");
  console.log(
    `  1. Open this link on any device:\n       ${start.verificationUrl}`,
  );
  console.log(`  2. Enter code: ${chalk.bold(start.userCode)}`);
  console.log("");

  const tokens = await pollClineDeviceAuth(start, {
    onPending: (remaining) => {
      const mm = Math.floor(remaining / 60);
      const ss = String(remaining % 60).padStart(2, "0");
      process.stderr.write(
        `\rWaiting for approval… ${mm}:${ss} remaining (Ctrl-C to cancel)   `,
      );
    },
  });
  process.stderr.write("\n");
  return tokens;
}

export async function resolveClineCredentialInteractive(): Promise<
  string | undefined
> {
  return (await resolveClineTokensInteractive())?.accessToken;
}

export async function authOmnirush(
  providerValue: string,
  options: { import?: boolean | undefined } = {},
): Promise<void> {
  const provider = assertProvider(providerValue);
  if (provider !== "omnirush") {
    throw new Error(
      `Device sign-in is only supported for the omnirush provider (got "${provider}"). Use \`clai set ${provider} <key>\` instead.`,
    );
  }

  if (options.import) {
    process.stderr.write("Looking for an existing omnirush CLI sign-in…\n");
    const tokens = await importExistingOmnirushAuth();
    if (!tokens) {
      process.exitCode = 5;
      throw new Error(
        "No usable omnirush credential found. Sign in with `clai auth omnirush` (no --import) or run `omnirush login` first.",
      );
    }
    const storage = await appendProviderKey("omnirush", tokens.accessToken, {
      refreshToken: tokens.refreshToken,
    });
    if (storage === "fallback") {
      process.exitCode = 3;
      console.warn(
        chalk.yellow(
          `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
        ),
      );
    }
    const multi = await getProviderKeys("omnirush");
    console.log(
      `imported omnirush ${maskSecret(tokens.accessToken)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
    );
    return;
  }

  const tokens = await resolveOmnirushTokensInteractive();
  if (!tokens) {
    process.exitCode = 5;
    throw new Error("Omnirush authentication failed or was cancelled.");
  }
  const storage = await appendProviderKey("omnirush", tokens.accessToken, {
    refreshToken: tokens.refreshToken,
  });
  if (storage === "fallback") {
    process.exitCode = 3;
    console.warn(
      chalk.yellow(
        `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
      ),
    );
  }
  const multi = await getProviderKeys("omnirush");
  console.log(
    `authenticated omnirush ${maskSecret(tokens.accessToken)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
  );
}

export async function resolveOmnirushTokensInteractive(): Promise<
  OmnirushOAuthTokens | undefined
> {
  const start = await startOmnirushDeviceAuth();
  console.log("To authenticate Omnirush:");
  console.log(
    `  1. Open this link on any device:\n       ${start.verificationUrlComplete}`,
  );
  console.log(`  2. Enter code: ${chalk.bold(start.userCode)}`);
  console.log("");

  const tokens = await pollOmnirushDeviceAuth(start, {
    onPending: (remaining) => {
      const mm = Math.floor(remaining / 60);
      const ss = String(remaining % 60).padStart(2, "0");
      process.stderr.write(
        `\rWaiting for approval… ${mm}:${ss} remaining (Ctrl-C to cancel)   `,
      );
    },
  });
  process.stderr.write("\n");
  return tokens;
}

export async function authCodex(
  providerValue: string,
  options: {
    import?: boolean | undefined;
    browser?: boolean | undefined;
    headless?: boolean | undefined;
  } = {},
): Promise<void> {
  const provider = assertProvider(providerValue);
  const label = getProvider(provider).displayName;
  if (provider !== "codex") {
    throw new Error(
      `OAuth browser sign-in is only supported for the ${label} provider. Use \`clai set ${provider} <key>\` instead.`,
    );
  }

  if (options.import) {
    process.stderr.write("Looking for an existing Chatgpt Subscription sign-in…\n");
    const key = await importExistingCodexKey();
    if (!key) {
      process.exitCode = 5;
      throw new Error(
        "No usable ChatGPT Subscription credential found. Sign in with `clai auth chatgpt` (no --import) or install Codex CLI and log in first.",
      );
    }
    const storage = await appendProviderKey("codex", key);
    if (storage === "fallback") {
      process.exitCode = 3;
      console.warn(
        chalk.yellow(
          `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
        ),
      );
    }
    const multi = await getProviderKeys("codex");
    console.log(
      `imported Chatgpt Subscription ${maskSecret(key)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
    );
    return;
  }

  let credential: CodexCredential | undefined;
  if (options.headless) {
    credential = await resolveCodexCredentialInteractive();
  } else {
    const method = options.browser
      ? "browser"
      : await askChoice<"browser" | "headless" | "apikey">(
          "How do you want to sign in to ChatGPT Subscription?",
          [
            {
              name: "Sign in with ChatGPT (browser) — opens auth.openai.com login",
              value: "browser",
            },
            {
              name: "Sign in with ChatGPT (headless) — device code on any device",
              value: "headless",
            },
            {
              name: "Manually enter an access token / API key",
              value: "apikey",
            },
          ],
        );
    if (!method) {
      console.log("cancelled");
      return;
    }
    if (method === "headless") {
      credential = await resolveCodexCredentialInteractive();
    } else if (method === "apikey") {
      const pasted = await askSecret(
        "Paste a Chatgpt Subscription access token or stored `codex:` key:",
      );
      const key = pasted ? codexKeyFromAccessToken(pasted) ?? (pasted.startsWith("codex:") ? pasted : undefined) : undefined;
      if (!key) {
        process.exitCode = 5;
        throw new Error(
          "That token is not a valid ChatGPT access token (no chatgpt account id). Sign in with `clai auth chatgpt` instead.",
        );
      }
      await storeCodexKey(key);
      return;
    } else {
      try {
        const handle = await startCodexBrowserAuth();
        console.log("To authenticate ChatGPT Subscription:");
        console.log(`  Open this link in your browser:\n       ${handle.url}\n`);
        console.log(`Waiting for browser authorization…\n`);
        await openSystemBrowser(handle.url).catch(() => {});
        credential = await handle.waitForCredential();
      } catch (error) {
        if (options.browser) throw error;
        console.warn(
          chalk.yellow(
            `Browser sign-in unavailable (${error instanceof Error ? error.message : String(error)}); falling back to device code.`,
          ),
        );
        credential = await resolveCodexCredentialInteractive();
      }
    }
  }

  if (!credential) {
    process.exitCode = 5;
    throw new Error("ChatGPT Subscription authentication failed or was cancelled.");
  }
  await storeCodexKey(encodeCodexKey(credential));
}

async function storeCodexKey(key: string): Promise<void> {
  const storage = await appendProviderKey("codex", key);
  if (storage === "fallback") {
    process.exitCode = 3;
    console.warn(
      chalk.yellow(
        `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
      ),
    );
  }
  const multi = await getProviderKeys("codex");
  console.log(
    `authenticated Chatgpt Subscription ${maskSecret(key)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
  );
}

export async function authCopilot(
  providerValue: string,
  options: { import?: boolean | undefined } = {},
): Promise<void> {
  const provider = assertProvider(providerValue);
  const label = getProvider(provider).displayName;
  if (provider !== "copilot") {
    throw new Error(
      `OAuth browser sign-in is only supported for the ${label} provider. Use \`clai set ${provider} <key>\` instead.`,
    );
  }

  if (options.import) {
    process.stderr.write("Looking for an existing Github Copilot sign-in…\n");
    const key = await importExistingCopilotKey();
    if (!key) {
      process.exitCode = 5;
      throw new Error(
        "No usable Github Copilot credential found. Sign in with `clai auth copilot` (no --import) or install Copilot CLI/VS Code and log in first.",
      );
    }
    const storage = await appendProviderKey("copilot", key);
    if (storage === "fallback") {
      process.exitCode = 3;
      console.warn(
        chalk.yellow(
          `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
        ),
      );
    }
    const multi = await getProviderKeys("copilot");
    console.log(
      `imported Github Copilot ${maskSecret(key)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
    );
    return;
  }

  const token = await resolveCopilotCredentialInteractive();
  if (!token) {
    process.exitCode = 5;
    throw new Error("Github Copilot authentication failed or was cancelled.");
  }
  const storage = await appendProviderKey("copilot", token);
  if (storage === "fallback") {
    process.exitCode = 3;
    console.warn(
      chalk.yellow(
        `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
      ),
    );
  }
  const multi = await getProviderKeys("copilot");
  console.log(
    `authenticated Github Copilot ${maskSecret(token)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
  );
}

export async function authKiro(
  providerValue: string,
  options: {
    import?: boolean | undefined;
    browser?: boolean | undefined;
    headless?: boolean | undefined;
  } = {},
): Promise<void> {
  const provider = assertProvider(providerValue);
  const label = getProvider(provider).displayName;
  if (provider !== "kiro") {
    throw new Error(
      `OAuth sign-in is only supported for the ${label} provider. Use \`clai set ${provider} <key>\` instead.`,
    );
  }

  if (options.import) {
    process.stderr.write("Looking for an existing Kiro CLI/Desktop or AWS SSO sign-in…\n");
    const cred = await importExistingKiroAuth();
    if (!cred) {
      process.exitCode = 5;
      throw new Error(
        "No usable Kiro credential found. Sign in with `clai auth kiro` (no --import) or install Kiro CLI/Desktop and log in first.",
      );
    }
    const key = encodeKiroKey(cred);
    const storage = await appendProviderKey("kiro", key, {
      ...(cred.refreshToken ? { refreshToken: cred.refreshToken } : {}),
      ...(cred.expiresAt !== undefined ? { expiresAt: cred.expiresAt } : {}),
    });
    if (storage === "fallback") {
      process.exitCode = 3;
      console.warn(
        chalk.yellow(
          `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
        ),
      );
    }
    const multi = await getProviderKeys("kiro");
    console.log(
      `imported Kiro AI ${maskSecret(key)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
    );
    return;
  }

  let credential: KiroCredential | undefined;
  if (options.headless) {
    credential = await resolveKiroHeadlessAuthInteractive();
  } else if (options.browser) {
    credential = await resolveKiroPortalAuthInteractive();
  } else {
    const method = await askChoice<"kiro-cli" | "builder-id" | "idc" | "import" | "apikey">(
      "How do you want to sign in to Kiro AI?",
      [
        {
          name: "Sign in with Kiro (recommended) — Google, GitHub, or Builder ID (browser, or device code over SSH)",
          value: "kiro-cli",
        },
        {
          name: "Sign in with AWS Builder ID — device code on any device",
          value: "builder-id",
        },
        {
          name: "Sign in with AWS IAM Identity Center (IDC) — enterprise SSO",
          value: "idc",
        },
        {
          name: "Import existing Kiro CLI / Desktop or AWS SSO sign-in",
          value: "import",
        },
        {
          name: "Manually enter an API key or access/refresh token",
          value: "apikey",
        },
      ],
    );

    if (!method) {
      console.log("cancelled");
      return;
    }

    if (method === "kiro-cli") {
      credential = await resolveKiroPortalAuthInteractive();
    } else if (method === "builder-id") {
      credential = await resolveKiroDeviceAuthInteractive({ authMethod: "builder-id" });
    } else if (method === "idc") {
      const startUrl = await askLine(
        "Enter AWS IAM Identity Center Start URL (e.g. https://my-org.awsapps.com/start):",
      );
      if (!startUrl) {
        console.log("cancelled");
        return;
      }
      const region = await askLine("Enter AWS region (default us-east-1):");
      credential = await resolveKiroDeviceAuthInteractive({
        authMethod: "idc",
        startUrl: startUrl.trim(),
        region: region?.trim() || "us-east-1",
      });
    } else if (method === "import") {
      credential = await importExistingKiroAuth();
      if (!credential) {
        process.exitCode = 5;
        throw new Error("No usable Kiro credential found to import.");
      }
    } else if (method === "apikey") {
      const pasted = await askSecret(
        "Paste a Kiro API key, access token, or refresh token:",
      );
      if (!pasted?.trim()) {
        console.log("cancelled");
        return;
      }
      const raw = pasted.trim();
      if (raw.startsWith("aorAAAAAG")) {
        const { refreshKiroToken } = await import("../llm/kiro-auth.js");
        credential = await refreshKiroToken(raw);
      } else {
        credential = {
          accessToken: raw,
          apiKey: raw,
          authMethod: "api_key",
          region: "us-east-1",
        };
      }
    }
  }

  if (!credential) {
    process.exitCode = 5;
    throw new Error("Kiro AI authentication failed or was cancelled.");
  }

  const key = encodeKiroKey(credential);
  const storage = await appendProviderKey("kiro", key, {
    ...(credential.refreshToken ? { refreshToken: credential.refreshToken } : {}),
    ...(credential.expiresAt !== undefined ? { expiresAt: credential.expiresAt } : {}),
  });
  if (storage === "fallback") {
    process.exitCode = 3;
    console.warn(
      chalk.yellow(
        `Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.`,
      ),
    );
  }
  const multi = await getProviderKeys("kiro");
  console.log(
    `authenticated Kiro AI ${maskSecret(key)} · ${multi.keys.length} key${multi.keys.length === 1 ? "" : "s"} total`,
  );
}

export async function resolveKiroDeviceAuthInteractive(
  options: {
    authMethod?: "builder-id" | "idc" | undefined;
    startUrl?: string | undefined;
    region?: string | undefined;
  } = {},
): Promise<KiroCredential | undefined> {
  const start = await startKiroDeviceAuth(options);
  console.log("To authenticate Kiro AI:");
  console.log(
    `  1. Open this link on any device:\n       ${start.verificationUriComplete || start.verificationUri}`,
  );
  console.log(`  2. Enter code: ${chalk.bold(start.userCode)}`);
  console.log("");

  const credential = await pollKiroDeviceAuth(start, {
    onPending: (remaining) => {
      const mm = Math.floor(remaining / 60);
      const ss = String(remaining % 60).padStart(2, "0");
      process.stderr.write(
        `\rWaiting for Kiro approval… ${mm}:${ss} remaining (Ctrl-C to cancel)   `,
      );
    },
  });
  process.stderr.write("\n");
  return credential;
}

export async function resolveKiroPortalAuthInteractive(): Promise<
  KiroCredential | undefined
> {
  if (isHeadlessEnvironment()) return resolveKiroHeadlessAuthInteractive();

  const { authorizeUrl, codeVerifier, state } = createKiroCliAuthorizationFlow();

  let server: KiroCliCallbackServer | undefined;
  try {
    server = listenForKiroCliCallback({ expectedState: state });
  } catch {
    server = undefined;
  }

  console.log("To authenticate Kiro AI:");
  console.log(`  Opening browser link:\n       ${authorizeUrl}\n`);
  await openSystemBrowser(authorizeUrl).catch(() => {});
  if (server) {
    console.log(
      "Waiting for browser sign-in (Google / GitHub / Builder ID)… clai will continue automatically.",
    );
    console.log("Or paste the redirect URL / code below.");
  } else {
    console.log(
      "Could not listen on localhost:3128. Sign in, then paste the final redirect URL / code below.",
    );
  }

  const codeOrUrlPromise = askLine(
    "Paste the redirect URL or code here (or leave blank to cancel):",
  );

  if (!server) {
    const pasted = await codeOrUrlPromise;
    if (!pasted?.trim()) return undefined;
    const cb = parseKiroCliCallback(pasted.trim());
    if (cb.state && cb.state !== state) {
      throw new Error("Kiro sign-in state mismatch — start again");
    }
    return exchangeKiroPortalCode(cb, codeVerifier);
  }

  const pasteResult = codeOrUrlPromise.then((pasted) => ({
    kind: "paste" as const,
    pasted,
  }));
  const result = await Promise.race([
    server.promise.then(
      (cb) => ({ kind: "callback" as const, cb }),
      () => pasteResult,
    ),
    pasteResult,
  ]);

  if (result.kind === "callback") {
    server.close();
    await codeOrUrlPromise.catch(() => {});
    return exchangeKiroPortalCode(result.cb, codeVerifier);
  }

  const pasted = result.pasted;
  if (!pasted?.trim()) {
    server.close();
    return undefined;
  }
  const cb = parseKiroCliCallback(pasted.trim());
  server.close();
  if (cb.state && cb.state !== state) {
    throw new Error("Kiro sign-in state mismatch — start again");
  }
  return exchangeKiroPortalCode(cb, codeVerifier);
}

async function resolveKiroHeadlessAuthInteractive(): Promise<KiroCredential | undefined> {
  const method = await askChoice<"github" | "google" | "builder-id">(
    "No local browser detected (SSH/headless). Sign in with a code on any device:",
    [
      { name: "GitHub — open a link and approve on any device", value: "github" },
      { name: "Google — open a link and approve on any device", value: "google" },
      { name: "AWS Builder ID — device code on any device", value: "builder-id" },
    ],
  );
  if (!method) return undefined;
  if (method === "builder-id") {
    return resolveKiroDeviceAuthInteractive({ authMethod: "builder-id" });
  }
  return resolveKiroSocialDeviceAuthInteractive(method);
}

export async function resolveKiroSocialDeviceAuthInteractive(
  provider: KiroSocialProvider,
): Promise<KiroCredential | undefined> {
  const start = await startKiroSocialDeviceAuth(provider);
  const label = provider === "google" ? "Google" : "GitHub";
  console.log(`To authenticate Kiro AI with ${label}:`);
  console.log(`  1. Open this link on any device:\n       ${start.verificationUriComplete}`);
  console.log(`  2. Confirm code: ${chalk.bold(start.userCode)}`);
  console.log("");
  const credential = await pollKiroSocialDeviceAuth(start, {
    onPending: (remaining) => {
      const mm = Math.floor(remaining / 60);
      const ss = String(remaining % 60).padStart(2, "0");
      process.stderr.write(
        `\rWaiting for Kiro approval… ${mm}:${ss} remaining (Ctrl-C to cancel)   `,
      );
    },
  });
  process.stderr.write("\n");
  return credential;
}

export async function resolveKiroSocialAuthInteractive(
  provider: "google" | "github",
): Promise<KiroCredential | undefined> {
  if (isHeadlessEnvironment()) return resolveKiroSocialDeviceAuthInteractive(provider);
  const { url, codeVerifier } = await startKiroSocialAuth(provider);
  const label = provider === "google" ? "Google" : "GitHub";
  console.log(`To authenticate Kiro AI with ${label}:`);
  console.log(`  Opening browser link:\n       ${url}\n`);
  await openSystemBrowser(url).catch(() => {});
  console.log("After signing in, your browser will redirect to a kiro:// URL.");
  const codeOrUrl = await askLine(
    "Paste the redirect URL or code here (or leave blank to cancel):",
  );
  if (!codeOrUrl?.trim()) return undefined;
  return exchangeKiroSocialCode(codeOrUrl.trim(), codeVerifier);
}

export async function resolveKiroCredentialInteractive(): Promise<
  KiroCredential | undefined
> {
  return resolveKiroDeviceAuthInteractive({ authMethod: "builder-id" });
}

export async function resolveCodexCredentialInteractive(): Promise<
  CodexCredential | undefined
> {
  const start = await startCodexDeviceAuth();
  console.log("To authenticate ChatGPT Subscription:");
  console.log(
    `  1. Open this link on any device:\n       ${start.verificationUrl}`,
  );
  console.log(`  2. Enter code: ${chalk.bold(start.userCode)}`);
  console.log("");

  const credential = await pollCodexDeviceAuth(start, {
    onPending: (remaining) => {
      const mm = Math.floor(remaining / 60);
      const ss = String(remaining % 60).padStart(2, "0");
      process.stderr.write(
        `\rWaiting for approval… ${mm}:${ss} remaining (Ctrl-C to cancel)   `,
      );
    },
  });
  process.stderr.write("\n");
  return credential;
}

export async function resolveCopilotCredentialInteractive(): Promise<
  string | undefined
> {
  const start = await startCopilotDeviceAuth();
  console.log("To authenticate Github Copilot:");
  console.log(
    `  1. Open this link on any device:\n       ${start.verificationUrl}`,
  );
  console.log(`  2. Enter code: ${chalk.bold(start.userCode)}`);
  console.log("");

  const token = await pollCopilotDeviceAuth(start, {
    onPending: (remaining) => {
      const mm = Math.floor(remaining / 60);
      const ss = String(remaining % 60).padStart(2, "0");
      process.stderr.write(
        `\rWaiting for approval… ${mm}:${ss} remaining (Ctrl-C to cancel)   `,
      );
    },
  });
  process.stderr.write("\n");
  return token;
}

export async function providerSwitcher(
  providerValue?: string | undefined,
): Promise<void> {
  if (providerValue) {
    await useProvider(providerValue);
    return;
  }

  const config = getConfig();
  const statuses = await listProviderStatuses(config.defaultProvider);
  const selected = await askChoice<ProviderId>(
    "Select provider:",
    statuses.map((status) => {
      const label = getProvider(status.provider).displayName;
      return {
        name: `${label.padEnd(34)} ${status.configured ? "✓ key set" : "✗ no key"}${status.active ? " (active)" : ""}`,
        value: status.provider,
      };
    }),
  );
  if (!selected) {
    console.log("provider unchanged");
    return;
  }
  await useProvider(selected);
}

export async function setKeyPicker(
  providerValue?: string | undefined,
  keyArg?: string | undefined,
): Promise<void> {
  if (providerValue) {
    await setProviderKey(providerValue, keyArg, {});
    return;
  }

  const config = getConfig();
  const statuses = await listProviderStatuses(config.defaultProvider);
  const selected = await askChoice<ProviderId>(
    "Set / add API key for provider:",
    statuses.map((status) => {
      const count = status.keyCount ?? (status.configured ? 1 : 0);
      const label =
        count > 1
          ? chalk.green(`✓ ${count} keys`)
          : status.configured
            ? chalk.green("✓ key set")
            : chalk.red("✗ no key");
      const name = getProvider(status.provider).displayName;
      return {
        name: `${name.padEnd(34)} ${label}${status.active ? chalk.hex(brandHex("dark", getDefaultIdentity()))(" (active)") : ""}`,
        value: status.provider,
      };
    }),
  );
  if (!selected) {
    console.log("cancelled");
    return;
  }

  const multi = await getProviderKeys(selected);
  const storedCount = multi.source === "env" ? 0 : multi.keys.length;
  if (storedCount > 0) {
    console.log(
      chalk.dim(
        `${selected} has ${storedCount} key(s). New key will be added (multi-key).`,
      ),
    );
  }
  await setProviderKey(selected, undefined, {});
}

export async function unsetKeyPicker(
  providerValue?: string | undefined,
): Promise<void> {
  if (providerValue) {
    await unsetProviderKey(providerValue);
    return;
  }

  const config = getConfig();
  const statuses = await listProviderStatuses(config.defaultProvider);
  const selected = await askChoice<ProviderId>(
    "Unset API key for provider:",
    statuses.map((status) => ({
      name: `${getProvider(status.provider).displayName.padEnd(34)} ${status.configured ? chalk.green("✓ ") + (status.maskedKey ?? "key set") : chalk.red("✗ no key")}${status.active ? chalk.hex(brandHex("dark", getDefaultIdentity()))(" (active)") : ""}`,
      value: status.provider,
    })),
  );
  if (!selected) {
    console.log("cancelled");
    return;
  }

  const secret = await getProviderSecret(selected);
  if (!secret.value && selected !== "ollama") {
    console.log(chalk.dim(`${selected} has no key to unset`));
    return;
  }
  await unsetProviderKey(selected);
}
