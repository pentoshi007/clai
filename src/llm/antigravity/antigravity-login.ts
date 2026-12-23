import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  ANTIGRAVITY_OAUTH_MANUAL_REDIRECT_URI,
  AntigravityAuthError,
  antigravityCodeFromInput,
  buildAntigravityLoginUrl,
  createAntigravityOAuthState,
  createAntigravityPkce,
  exchangeAntigravityAuthorizationCode,
  fetchAntigravityUserInfo,
  type AntigravityOAuthTokens,
} from "./antigravity-oauth.js";

export const ANTIGRAVITY_OAUTH_TIMEOUT_MS = 5 * 60 * 1000;
export const ANTIGRAVITY_CALLBACK_PATH = "/auth/callback";

const SUCCESS_TEXT =
  "Sign-in complete. You can close this tab and return to your terminal.";
const FAILURE_TEXT = "Sign-in was not completed. You can close this tab.";
const INVALID_STATE_TEXT = "Invalid or missing state parameter.";
const MISSING_CODE_TEXT = "Missing authorization code.";

export interface AntigravityManualLogin {
  readonly url: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
}

export interface AntigravityBrowserLoginOptions {
  readonly openBrowser?: ((url: string) => Promise<void>) | undefined;
  readonly onAuthorizationUrl?: ((url: string) => void) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

interface CallbackContext {
  readonly state: string;
  readonly codeVerifier: string;
  readonly redirectUri: () => string;
  readonly signal?: AbortSignal | undefined;
  readonly finish: (settle: () => void, force?: boolean) => void;
  readonly resolve: (tokens: AntigravityOAuthTokens) => void;
  readonly reject: (error: unknown) => void;
}

export function canOpenAntigravityBrowser(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.CLAI_NO_BROWSER || env.CI || env.DEBIAN_FRONTEND === "noninteractive") return false;
  if (env.BROWSER === "none" || env.BROWSER === "www-browser") return false;
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  return platform !== "linux" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.MIR_SOCKET);
}

async function withAntigravityEmail(
  tokens: AntigravityOAuthTokens,
  signal?: AbortSignal,
): Promise<AntigravityOAuthTokens> {
  if (tokens.email) return tokens;
  const profile = await fetchAntigravityUserInfo(
    tokens.accessToken,
    signal ? { signal } : {},
  ).catch(() => undefined);
  return profile?.email ? { ...tokens, email: profile.email } : tokens;
}

export async function exchangeAntigravityLoginCode(options: {
  readonly input: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<AntigravityOAuthTokens> {
  const code = antigravityCodeFromInput(options.input);
  if (!code) {
    throw new AntigravityAuthError("Antigravity authorization code is missing.");
  }
  const tokens = await exchangeAntigravityAuthorizationCode({
    code,
    codeVerifier: options.codeVerifier,
    redirectUri: options.redirectUri,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return withAntigravityEmail(tokens, options.signal);
}

export function startAntigravityManualLogin(): AntigravityManualLogin {
  const pkce = createAntigravityPkce();
  const state = createAntigravityOAuthState();
  const redirectUri = ANTIGRAVITY_OAUTH_MANUAL_REDIRECT_URI;
  return {
    url: buildAntigravityLoginUrl({
      redirectUri,
      state,
      codeChallenge: pkce.challenge,
    }),
    state,
    codeVerifier: pkce.verifier,
    redirectUri,
  };
}

function respondCallback(
  res: ServerResponse,
  status: number,
  text: string,
): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Connection", "close");
  res.end(text);
}

function failCallback(
  res: ServerResponse,
  context: CallbackContext,
  status: number,
  text: string,
  message: string,
): void {
  respondCallback(res, status, text);
  context.finish(() => context.reject(new AntigravityAuthError(message)));
}

function handleAntigravityCallback(
  req: IncomingMessage,
  res: ServerResponse,
  context: CallbackContext,
): void {
  const requestUrl = new URL(req.url ?? "/", "http://localhost");
  if (requestUrl.pathname !== ANTIGRAVITY_CALLBACK_PATH) {
    res.statusCode = 404;
    res.end();
    return;
  }
  const error = requestUrl.searchParams.get("error");
  if (error) {
    const reason = requestUrl.searchParams.get("error_description") || error;
    failCallback(res, context, 200, FAILURE_TEXT, `Antigravity sign-in failed: ${reason}`);
    return;
  }
  if (requestUrl.searchParams.get("state") !== context.state) {
    failCallback(
      res,
      context,
      400,
      INVALID_STATE_TEXT,
      "Antigravity sign-in callback state did not match.",
    );
    return;
  }
  const code = requestUrl.searchParams.get("code");
  if (!code) {
    failCallback(
      res,
      context,
      400,
      MISSING_CODE_TEXT,
      "Antigravity sign-in callback contained no authorization code.",
    );
    return;
  }
  respondCallback(res, 200, SUCCESS_TEXT);
  exchangeAntigravityLoginCode({
    input: code,
    codeVerifier: context.codeVerifier,
    redirectUri: context.redirectUri(),
    ...(context.signal ? { signal: context.signal } : {}),
  })
    .then((tokens) => context.finish(() => context.resolve(tokens)))
    .catch((exchangeError: unknown) =>
      context.finish(() =>
        context.reject(
          exchangeError instanceof Error ? exchangeError : new Error(String(exchangeError)),
        ),
      ),
    );
}

export function startAntigravityBrowserLogin(
  options: AntigravityBrowserLoginOptions = {},
): Promise<AntigravityOAuthTokens> {
  const pkce = createAntigravityPkce();
  const state = createAntigravityOAuthState();
  const timeoutMs = options.timeoutMs ?? ANTIGRAVITY_OAUTH_TIMEOUT_MS;
  return new Promise<AntigravityOAuthTokens>((resolve, reject) => {
    const server = createServer();
    let redirectUri = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const cleanup = (force: boolean): void => {
      if (timer) clearTimeout(timer);
      if (force) server.closeAllConnections?.();
      server.close(() => undefined);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (settle: () => void, force = false): void => {
      if (settled) return;
      settled = true;
      cleanup(force);
      settle();
    };
    const onAbort = (): void =>
      finish(() => reject(new AntigravityAuthError("Antigravity sign-in was cancelled.")), true);
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    server.on("request", (req, res) =>
      handleAntigravityCallback(req, res, {
        state,
        codeVerifier: pkce.verifier,
        redirectUri: () => redirectUri,
        signal: options.signal,
        finish,
        resolve,
        reject,
      }),
    );
    server.on("error", (error) => finish(() => reject(error), true));
    server.listen(0, "localhost", () => {
      const port = (server.address() as AddressInfo).port;
      redirectUri = `http://localhost:${port}${ANTIGRAVITY_CALLBACK_PATH}`;
      const url = buildAntigravityLoginUrl({ redirectUri, state, codeChallenge: pkce.challenge });
      timer = setTimeout(
        () => finish(() => reject(new AntigravityAuthError("Antigravity sign-in timed out.")), true),
        timeoutMs,
      );
      timer.unref?.();
      options.onAuthorizationUrl?.(url);
      void options.openBrowser?.(url).catch(() => undefined);
    });
  });
}
