import { ProviderError } from "../http.js";
import { readGrokCliCredential } from "./supergrok-cli-import.js";
import type { SupergrokCredential } from "./supergrok-credential.js";
import { pollSupergrokDeviceAuth, startSupergrokDeviceAuth } from "./supergrok-oauth.js";

export type SupergrokSignInMethod = "browser" | "headless" | "import";

export interface SupergrokSignInOption {
  readonly value: SupergrokSignInMethod;
  readonly label: string;
  readonly description: string;
}

type Environment = Readonly<Record<string, string | undefined>>;

export function canOpenSupergrokBrowser(env: Environment = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.CLAI_NO_BROWSER || env.CI || env.BROWSER === "none") return false;
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  return platform === "darwin" || platform === "win32" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.TERMUX_VERSION);
}

export function supergrokSignInOptions(browserAvailable = canOpenSupergrokBrowser()): SupergrokSignInOption[] {
  const browser: SupergrokSignInOption = {
    value: "browser",
    label: "Sign in with Grok (browser)",
    description: "opens accounts.x.ai in your browser",
  };
  const headless: SupergrokSignInOption = {
    value: "headless",
    label: "Sign in with Grok (headless / SSH)",
    description: "approve a link and code on any device",
  };
  return [
    ...(browserAvailable ? [browser, headless] : [headless, browser]),
    { value: "import", label: "Import existing Grok CLI sign-in", description: "shares its session, so Grok CLI may ask you to sign in again later" },
  ];
}

export interface SupergrokSignInPrompt {
  readonly url: string;
  readonly verificationUrl: string;
  readonly userCode: string;
  readonly expiresInMinutes: number;
}

export interface SupergrokSignInHandlers {
  readonly signal: AbortSignal;
  readonly showPrompt: (prompt: SupergrokSignInPrompt) => void;
  readonly openBrowser: (url: string) => Promise<void>;
  readonly browserFailed: () => void;
}

export async function signInToSupergrok(method: SupergrokSignInMethod, handlers: SupergrokSignInHandlers): Promise<SupergrokCredential> {
  if (method === "import") {
    const credential = await readGrokCliCredential();
    if (!credential) throw new ProviderError("No Grok CLI sign-in was found on this machine.");
    return credential;
  }
  const { signal } = handlers;
  const start = await startSupergrokDeviceAuth({ signal });
  signal.throwIfAborted();
  handlers.showPrompt({
    url: start.signInUrl,
    verificationUrl: start.verificationUrl,
    userCode: start.userCode,
    expiresInMinutes: Math.max(1, Math.round((start.expiresAt - Date.now()) / 60_000)),
  });
  if (method === "browser") {
    await handlers.openBrowser(start.signInUrl).catch(() => {
      if (!signal.aborted) handlers.browserFailed();
    });
  }
  return pollSupergrokDeviceAuth(start, { signal });
}
