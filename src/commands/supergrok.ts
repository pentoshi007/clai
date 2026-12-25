import { assertProvider } from "../llm/provider.js";
import { storedSupergrokAccounts, storeSupergrokAccount } from "../llm/supergrok/supergrok-accounts.js";
import { supergrokAccountName, type SupergrokCredential } from "../llm/supergrok/supergrok-credential.js";
import {
  signInToSupergrok,
  supergrokSignInOptions,
  type SupergrokSignInHandlers,
  type SupergrokSignInMethod,
} from "../llm/supergrok/supergrok-login.js";
import { openSystemBrowser } from "../mcp/auth/loopback.js";
import { askChoice } from "../noninteractive/readline-prompts.js";
import { getFallbackKeysPath, getProviderKeys } from "../store/keys.js";

export interface SupergrokAuthOptions {
  readonly import?: boolean | undefined;
  readonly browser?: boolean | undefined;
  readonly headless?: boolean | undefined;
}

async function pickMethod(options: SupergrokAuthOptions): Promise<SupergrokSignInMethod | undefined> {
  if (options.import) return "import";
  if (options.headless) return "headless";
  if (options.browser) return "browser";
  if (!process.stdin.isTTY) return "headless";
  return askChoice<SupergrokSignInMethod>(
    "How do you want to sign in to your Grok subscription?",
    supergrokSignInOptions().map(({ value, label, description }) => ({ value, name: `${label} — ${description}` })),
  );
}

function terminalHandlers(signal: AbortSignal): SupergrokSignInHandlers {
  return {
    signal,
    showPrompt: ({ url, verificationUrl, userCode, expiresInMinutes }) => {
      process.stderr.write(
        `Open this link on any device to sign in with the X or xAI account that has your subscription:\n  ${url}\n\n` +
        `If asked, go to ${verificationUrl} and enter code: ${userCode}\n` +
        `Waiting for approval (${expiresInMinutes}-minute limit). Ctrl-C cancels.\n`,
      );
    },
    openBrowser: openSystemBrowser,
    browserFailed: () => process.stderr.write("Could not open a browser; open the link manually.\n"),
  };
}

async function reportStoredAccount(credential: SupergrokCredential): Promise<void> {
  const { source } = await getProviderKeys("supergrok");
  const { keys } = await storedSupergrokAccounts();
  if (source === "fallback") {
    process.exitCode = 3;
    process.stderr.write(`Warning: OS keychain unavailable; stored in ${getFallbackKeysPath()} with restricted permissions.\n`);
  }
  console.log(`authenticated supergrok (${supergrokAccountName(credential)}) · ${keys.length} account${keys.length === 1 ? "" : "s"}`);
}

export async function signInSupergrokInteractive(options: SupergrokAuthOptions = {}): Promise<boolean> {
  const method = await pickMethod(options);
  if (!method) return false;
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("Grok sign-in cancelled"));
  process.once("SIGINT", cancel);
  try {
    const credential = await signInToSupergrok(method, terminalHandlers(controller.signal));
    controller.signal.throwIfAborted();
    await storeSupergrokAccount(credential, true);
    await reportStoredAccount(credential);
    return true;
  } catch (error) {
    if (controller.signal.aborted) return false;
    process.exitCode = 5;
    throw error;
  } finally {
    process.removeListener("SIGINT", cancel);
  }
}

export async function authSupergrok(providerValue: string, options: SupergrokAuthOptions = {}): Promise<void> {
  if (assertProvider(providerValue) !== "supergrok") throw new Error("Grok subscription sign-in requires the supergrok provider.");
  if (!(await signInSupergrokInteractive(options))) console.log("cancelled");
}
