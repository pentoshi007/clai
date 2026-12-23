import { maskSecret } from "../../../llm/provider.js";
import { getProvider } from "../../../llm/router.js";
import type { KeysEditorAnswer } from "../../controllers/overlay-controller.js";
import {
  importFreshAntigravityCliCredential,
  refreshAntigravityAccount,
  storeAntigravityCredential,
} from "../../../llm/antigravity/antigravity-auth.js";
import type {
  AntigravityCliToken,
  AntigravityOAuthTokens,
} from "../../../llm/antigravity/antigravity-oauth.js";
import {
  canOpenAntigravityBrowser,
  exchangeAntigravityLoginCode,
  startAntigravityBrowserLogin,
  startAntigravityManualLogin,
} from "../../../llm/antigravity/antigravity-login.js";
import { openSystemBrowser } from "../../../mcp/auth/loopback.js";
import {
  getProviderKeys,
  MAX_PROVIDER_KEYS,
  setProviderKeys,
  unsetProviderSecret,
  type ProviderKeySlot,
} from "../../../store/keys.js";
import type { AppServices } from "../../bootstrap/composition-root.js";
import type { PickerOption } from "../../rendering/picker-filter.js";
import { pickAuthMethod } from "./auth-picker.js";
import { notice, resolveEditorRowsDetailed } from "./editors.js";

type AntigravityAuthMethod = "import" | "browser" | "manual";

function isAuthMethod(value: string | undefined): value is AntigravityAuthMethod {
  return value === "import" || value === "browser" || value === "manual";
}

function authOptions(): PickerOption[] {
  const browser: PickerOption = {
    value: "browser",
    label: "Sign in with Google (browser)",
    description: "opens accounts.google.com in your browser",
  };
  const manual: PickerOption = {
    value: "manual",
    label: "Sign in with Google (headless)",
    description: "open a link on any device and paste the code",
  };
  return [
    {
      value: "import",
      label: "Import existing Antigravity CLI (agy) sign-in",
      description: "reuse the agy sign-in from the OS keychain or token file",
    },
    ...(canOpenAntigravityBrowser() ? [browser, manual] : [manual, browser]),
  ];
}

function cliTokenToOAuthTokens(token: AntigravityCliToken): AntigravityOAuthTokens {
  return {
    accessToken: token.accessToken,
    ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
    ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
    ...(token.email ? { email: token.email } : {}),
    ...(token.authMethod ? { authMethod: token.authMethod } : {}),
  };
}

function accountSuffix(tokens: AntigravityOAuthTokens): string {
  return tokens.email ? ` · ${tokens.email}` : "";
}

async function importForUI(
  services: AppServices,
): Promise<AntigravityOAuthTokens | undefined> {
  try {
    const imported = await importFreshAntigravityCliCredential();
    notice(services, "info", `imported agy sign-in${imported.email ? ` · ${imported.email}` : ""}`);
    return cliTokenToOAuthTokens(imported);
  } catch (error) {
    notice(
      services,
      "warn",
      `could not import agy sign-in: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

async function browserLoginForUI(
  services: AppServices,
): Promise<AntigravityOAuthTokens | undefined> {
  const title = "Antigravity sign-in";
  if (!services.overlay.openPager(title, "Preparing Antigravity sign-in…", undefined, undefined, "plain")) {
    return undefined;
  }
  const controller = new AbortController();
  const ownsPager = (): boolean => {
    const state = services.overlay.getState();
    return state.kind === "pager" && state.title === title;
  };
  const unsubscribe = services.overlay.subscribe(() => {
    if (!ownsPager()) controller.abort();
  });
  const waiting = services.toast.info("waiting for Antigravity sign-in…", { sticky: true });
  try {
    const tokens = await startAntigravityBrowserLogin({
      signal: controller.signal,
      onAuthorizationUrl: (url) => {
        if (controller.signal.aborted) return;
        services.overlay.replacePagerBody(
          [
            "Sign in to Antigravity with your Google account:",
            "",
            `  ${url}`,
            "",
            "Open this link in your browser. clai will continue automatically.",
            "(close this pager to cancel)",
          ].join("\n"),
        );
      },
      openBrowser: (url) => openSystemBrowser(url),
    });
    controller.signal.throwIfAborted();
    notice(services, "info", `Google Antigravity authenticated${accountSuffix(tokens)}`);
    return tokens;
  } catch (error) {
    if (!controller.signal.aborted) {
      notice(
        services,
        "warn",
        `Antigravity sign-in failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return undefined;
  } finally {
    unsubscribe();
    services.toast.dismiss(waiting);
    if (ownsPager()) services.overlay.close();
  }
}

async function manualLoginForUI(
  services: AppServices,
): Promise<AntigravityOAuthTokens | undefined> {
  const pending = startAntigravityManualLogin();
  const pasted = await services.overlay.openSecret({
    title: "Google Antigravity sign-in",
    prompt:
      `Open this link in your browser:\n${pending.url}\n\n` +
      "After approving access, paste the authorization code or the full callback URL below:",
    reveal: true,
  });
  if (!pasted?.trim()) return undefined;
  const waiting = services.toast.info("completing Antigravity sign-in…", { sticky: true });
  try {
    const tokens = await exchangeAntigravityLoginCode({
      input: pasted,
      codeVerifier: pending.codeVerifier,
      redirectUri: pending.redirectUri,
    });
    notice(services, "info", `Google Antigravity authenticated${accountSuffix(tokens)}`);
    return tokens;
  } catch (error) {
    notice(
      services,
      "warn",
      `Antigravity sign-in failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  } finally {
    services.toast.dismiss(waiting);
  }
}

export async function runAntigravityAuthForUI(
  services: AppServices,
): Promise<AntigravityOAuthTokens | undefined> {
  for (;;) {
    const method = await pickAuthMethod(services, {
      title: "Antigravity sign-in method",
      options: authOptions(),
    });
    if (!isAuthMethod(method)) return undefined;
    const tokens =
      method === "import"
        ? await importForUI(services)
        : method === "browser"
          ? await browserLoginForUI(services)
          : await manualLoginForUI(services);
    if (tokens) return tokens;
  }
}

async function loadAntigravityKeys(): Promise<{
  keys: ProviderKeySlot[];
  activeIndex: number;
}> {
  const multi = await getProviderKeys("antigravity");
  return {
    keys: multi.source === "env" ? [] : multi.keys,
    activeIndex: multi.source === "env" ? 0 : multi.activeIndex,
  };
}

async function savePickerDraft(
  answer: Extract<KeysEditorAnswer, { action: "pick" }>,
  keys: readonly ProviderKeySlot[],
  activeIndex: number,
): Promise<void> {
  const byId = new Map(keys.map((key) => [key.id, key.value]));
  const detailed = answer.rows.flatMap((row) => {
    if (row.slotId) {
      const value = byId.get(row.slotId);
      return value ? [{ value, disabled: row.disabled === true }] : [];
    }
    const value = row.value.trim();
    return value ? [{ value, disabled: row.disabled === true }] : [];
  });
  await setProviderKeys(
    "antigravity",
    detailed.map((row) => row.value),
    answer.activeIndex ?? activeIndex,
    detailed.filter((row) => row.disabled).map((row) => row.value),
  );
}

async function saveAntigravityKeys(
  services: AppServices,
  answer: Extract<KeysEditorAnswer, { action: "save" }>,
  keys: readonly ProviderKeySlot[],
  activeIndex: number,
): Promise<void> {
  const byId = new Map(keys.map((key) => [key.id, key.value]));
  const detailed = resolveEditorRowsDetailed(answer.rows, byId);
  const resolved = detailed.map((row) => row.value);
  if (resolved.length === 0) {
    await unsetProviderSecret("antigravity");
    notice(services, "info", "unset all keys for Google Antigravity");
    return;
  }
  const provider = getProvider("antigravity");
  if (resolved.some((key) => !provider.validateKey(key))) {
    notice(services, "warn", "invalid Google Antigravity token");
    return;
  }
  if (resolved.length > MAX_PROVIDER_KEYS) {
    notice(services, "warn", `at most ${MAX_PROVIDER_KEYS} Google Antigravity accounts`);
    return;
  }
  await setProviderKeys(
    "antigravity",
    resolved,
    answer.activeIndex ?? activeIndex,
    detailed.filter((row) => row.disabled).map((row) => row.value),
  );
  const index = answer.activeIndex ?? activeIndex;
  notice(
    services,
    "info",
    resolved.length === 1
      ? `saved Google Antigravity · ${maskSecret(resolved[0]!)}`
      : `saved Google Antigravity · ${resolved.length} accounts · active: #${index + 1}`,
  );
}

export async function openAntigravityKeysFlow(
  services: AppServices,
): Promise<void> {
  let { keys, activeIndex } = await loadAntigravityKeys();
  for (;;) {
    services.overlay.close();
    const answer = await services.overlay.openKeysEditor({
      provider: "antigravity",
      heading: "ANTIGRAVITY ACCOUNTS",
      itemLabel: "account",
      addViaPicker: true,
      refreshable: true,
      initialKeys: keys.map((key) => ({
        id: key.id,
        masked: maskSecret(key.value),
        disabled: key.disabled === true,
      })),
      activeIndex,
    });
    if (!answer) {
      notice(services, "info", "cancelled");
      return;
    }
    if (answer.action === "reset") {
      await unsetProviderSecret("antigravity");
      notice(services, "info", "unset all keys for Google Antigravity");
      return;
    }
    if (answer.action === "pick") {
      await savePickerDraft(answer, keys, activeIndex);
      const tokens = await runAntigravityAuthForUI(services);
      if (tokens) {
        await storeAntigravityCredential(tokens);
        notice(services, "info", `added Google Antigravity account ${maskSecret(tokens.accessToken)}`);
      } else {
        notice(services, "info", "cancelled");
      }
      ({ keys, activeIndex } = await loadAntigravityKeys());
      continue;
    }
    if (answer.action === "refresh") {
      const selected = keys.find((key) => key.id === answer.slotId);
      if (!selected) {
        notice(services, "warn", "Google Antigravity account was not found");
      } else {
        try {
          notice(services, "info", "refreshing Google Antigravity account…");
          const fresh = await refreshAntigravityAccount(selected.id);
          notice(
            services,
            "info",
            `refreshed Google Antigravity account ${maskSecret(fresh.accessToken)}`,
          );
        } catch (error) {
          notice(
            services,
            "warn",
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      ({ keys, activeIndex } = await loadAntigravityKeys());
      continue;
    }
    await saveAntigravityKeys(services, answer, keys, activeIndex);
    return;
  }
}
