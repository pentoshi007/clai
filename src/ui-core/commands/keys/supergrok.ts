import { ProviderError } from "../../../llm/http.js";
import {
  removeSupergrokAccounts,
  saveSupergrokAccounts,
  storedSupergrokAccounts,
  storeSupergrokAccount,
} from "../../../llm/supergrok/supergrok-accounts.js";
import {
  decodeSupergrokCredential,
  supergrokAccountLabel,
  supergrokAccountName,
  type SupergrokCredential,
} from "../../../llm/supergrok/supergrok-credential.js";
import {
  signInToSupergrok,
  supergrokSignInOptions,
  type SupergrokSignInMethod,
  type SupergrokSignInPrompt,
} from "../../../llm/supergrok/supergrok-login.js";
import { refreshSupergrokAccount } from "../../../llm/supergrok/supergrok-session.js";
import { openSystemBrowser } from "../../../mcp/auth/loopback.js";
import { MAX_PROVIDER_KEYS } from "../../../store/keys.js";
import type { AppServices } from "../../bootstrap/composition-root.js";
import { pickAuthMethod } from "./auth-picker.js";
import { notice } from "./editors.js";

const SIGN_IN_TITLE = "Grok subscription sign-in";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function signInBody(method: SupergrokSignInMethod, { url, verificationUrl, userCode, expiresInMinutes }: SupergrokSignInPrompt): string {
  return [
    method === "browser" ? "Opening Grok sign-in in your browser…" : "Open this link on any device (phone or laptop):",
    "",
    url,
    "",
    `If asked, go to ${verificationUrl} and enter code: ${userCode}`,
    "",
    "Use the X or xAI account that has your subscription.",
    `clai will continue automatically after approval (${expiresInMinutes}-minute limit).`,
    "(close this pager to cancel)",
  ].join("\n");
}

async function signInWithPager(services: AppServices, method: SupergrokSignInMethod): Promise<SupergrokCredential | undefined> {
  if (!services.overlay.openPager(SIGN_IN_TITLE, "Preparing Grok sign-in…", undefined, undefined, "plain")) return undefined;
  const controller = new AbortController();
  const ownsPager = () => {
    const state = services.overlay.getState();
    return state.kind === "pager" && state.title === SIGN_IN_TITLE;
  };
  const unsubscribe = services.overlay.subscribe(() => {
    if (!ownsPager()) controller.abort();
  });
  const waiting = services.toast.info("waiting for Grok approval…", { sticky: true });
  try {
    const credential = await signInToSupergrok(method, {
      signal: controller.signal,
      showPrompt: (prompt) => {
        if (ownsPager()) services.overlay.replacePagerBody(signInBody(method, prompt));
      },
      openBrowser: openSystemBrowser,
      browserFailed: () => notice(services, "info", "Could not open a browser. Open the displayed link manually."),
    });
    controller.signal.throwIfAborted();
    notice(services, "info", `Grok subscription authenticated · ${supergrokAccountName(credential)}`);
    return credential;
  } catch (error) {
    if (!controller.signal.aborted) notice(services, "warn", `Grok sign-in failed: ${errorMessage(error)}`);
    return undefined;
  } finally {
    unsubscribe();
    services.toast.dismiss(waiting);
    if (ownsPager()) services.overlay.close();
  }
}

export async function runSupergrokAuthForUI(services: AppServices): Promise<SupergrokCredential | undefined> {
  for (;;) {
    const options = supergrokSignInOptions();
    const picked = await pickAuthMethod(services, { title: "Grok subscription sign-in method", options });
    const method = options.find(({ value }) => value === picked)?.value;
    if (!method) return undefined;
    const credential = await signInWithPager(services, method);
    if (credential) return credential;
  }
}

async function signInAgain(services: AppServices, stored: SupergrokCredential | undefined): Promise<void> {
  const fresh = await runSupergrokAuthForUI(services);
  if (!fresh) return;
  if (stored?.accountId && fresh.accountId !== stored.accountId) {
    throw new Error("Signed in as a different Grok account. Use Add account instead; the selected account was not changed.");
  }
  await storeSupergrokAccount(fresh);
}

async function refreshAccountForUI(services: AppServices, slotId: string): Promise<void> {
  const { keys } = await storedSupergrokAccounts();
  const slot = keys.find(({ id }) => id === slotId);
  if (!slot) throw new Error("Grok subscription account was not found.");
  try {
    const fresh = await refreshSupergrokAccount(slotId);
    notice(services, "info", `refreshed Grok subscription · ${supergrokAccountName(fresh)}`);
  } catch (error) {
    if (!(error instanceof ProviderError) || error.status !== 401) throw error;
    notice(services, "info", "Grok requires a new sign-in for this account.");
    await signInAgain(services, decodeSupergrokCredential(slot.value));
  }
}

export async function openSupergrokKeysFlow(services: AppServices): Promise<void> {
  for (;;) {
    const { keys, activeIndex } = await storedSupergrokAccounts();
    const answer = await services.overlay.openKeysEditor({
      provider: "supergrok",
      heading: "GROK SUBSCRIPTION ACCOUNTS",
      itemLabel: "account",
      addViaPicker: true,
      refreshable: true,
      maxRows: MAX_PROVIDER_KEYS,
      initialKeys: keys.map(({ id, value, disabled }) => ({ id, masked: supergrokAccountLabel(value), disabled: disabled === true })),
      activeIndex,
    });
    if (!answer) return;
    try {
      if (answer.action === "reset") {
        await removeSupergrokAccounts();
        notice(services, "info", "removed all Grok subscription accounts");
        return;
      }
      if (answer.rows) await saveSupergrokAccounts(answer.rows, answer.activeIndex ?? activeIndex);
      if (answer.action === "save") {
        notice(services, "info", "saved Grok subscription accounts");
        return;
      }
      if (answer.action === "refresh") {
        await refreshAccountForUI(services, answer.slotId);
        continue;
      }
      const credential = await runSupergrokAuthForUI(services);
      if (credential) await storeSupergrokAccount(credential);
    } catch (error) {
      notice(services, "warn", errorMessage(error));
    }
  }
}
