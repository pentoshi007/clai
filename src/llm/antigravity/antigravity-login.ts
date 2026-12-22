import { createServer } from "node:http";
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

const SUCCESS_HTML =
  '<!doctype html><html><body style="font-family:sans-serif;text-align:center;padding:40px;background:#111;color:#eee">' +
  '<h1 style="color:#30d158">✓ Signed in to Antigravity</h1><p>You can close this tab and return to clai.</p>' +
  "<script>setTimeout(()=>window.close(),2500)</script></body></html>";
const FAILURE_HTML =
  '<!doctype html><html><body style="font-family:sans-serif;text-align:center;padding:40px;background:#111;color:#eee">' +
  '<h1 style="color:#ff453a">Antigravity sign-in failed</h1><p>Return to clai for details.</p></body></html>';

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
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      server.closeAllConnections?.();
      server.close(() => undefined);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      settle();
    };
    const onAbort = (): void =>
      finish(() => reject(new AntigravityAuthError("Antigravity sign-in was cancelled.")));
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    server.on("request", (req, res) => {
      const requestUrl = new URL(req.url ?? "/", "http://localhost");
      if (requestUrl.pathname !== ANTIGRAVITY_CALLBACK_PATH) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const respond = (status: number, html: string): void => {
        res.statusCode = status;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(html);
      };
      const error = requestUrl.searchParams.get("error");
      if (error) {
        const reason = requestUrl.searchParams.get("error_description") || error;
        respond(400, FAILURE_HTML);
        finish(() => reject(new AntigravityAuthError(`Antigravity sign-in failed: ${reason}`)));
        return;
      }
      if (requestUrl.searchParams.get("state") !== state) {
        respond(400, FAILURE_HTML);
        finish(() =>
          reject(new AntigravityAuthError("Antigravity sign-in callback state did not match.")),
        );
        return;
      }
      const code = requestUrl.searchParams.get("code");
      if (!code) {
        respond(400, FAILURE_HTML);
        finish(() =>
          reject(
            new AntigravityAuthError(
              "Antigravity sign-in callback contained no authorization code.",
            ),
          ),
        );
        return;
      }
      exchangeAntigravityLoginCode({
        input: code,
        codeVerifier: pkce.verifier,
        redirectUri,
        ...(options.signal ? { signal: options.signal } : {}),
      })
        .then((tokens) => {
          respond(200, SUCCESS_HTML);
          finish(() => resolve(tokens));
        })
        .catch((exchangeError: unknown) => {
          respond(500, FAILURE_HTML);
          finish(() =>
            reject(
              exchangeError instanceof Error
                ? exchangeError
                : new Error(String(exchangeError)),
            ),
          );
        });
    });
    server.on("error", (error) => finish(() => reject(error)));
    server.listen(0, "localhost", () => {
      const port = (server.address() as AddressInfo).port;
      redirectUri = `http://localhost:${port}${ANTIGRAVITY_CALLBACK_PATH}`;
      const url = buildAntigravityLoginUrl({
        redirectUri,
        state,
        codeChallenge: pkce.challenge,
      });
      timer = setTimeout(
        () => finish(() => reject(new AntigravityAuthError("Antigravity sign-in timed out."))),
        timeoutMs,
      );
      if (typeof timer.unref === "function") timer.unref();
      options.onAuthorizationUrl?.(url);
      void options.openBrowser?.(url).catch(() => undefined);
    });
  });
}
