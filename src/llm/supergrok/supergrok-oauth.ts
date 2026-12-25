import { setTimeout as delay } from "node:timers/promises";
import { asRecord } from "../catalog-facts.js";
import { ProviderError } from "../http.js";
import {
  credentialFromTokens,
  SUPERGROK_SIGN_IN_HINT,
  textValue,
  type SupergrokCredential,
} from "./supergrok-credential.js";

const AUTH_BASE_URL = "https://auth.x.ai/oauth2";
const CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const SCOPE = "openid profile email offline_access grok-cli:access api:access conversations:read conversations:write";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const SIGN_IN_HOSTS = ["x.ai", "grok.com"];
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_LIFETIME_SECONDS = 600;
const DEFAULT_POLL_SECONDS = 5;
const SLOW_DOWN_SECONDS = 5;

const TERMINAL_DEVICE_ERRORS: Readonly<Record<string, string>> = {
  access_denied: "Grok sign-in was denied.",
  authorization_denied: "Grok sign-in was denied.",
  expired_token: "The Grok sign-in code expired. Start again.",
};

export interface SupergrokDeviceAuth {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly signInUrl: string;
  readonly expiresAt: number;
  readonly intervalSeconds: number;
}

interface OAuthResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly body: Record<string, unknown>;
}

interface RequestOptions {
  readonly signal?: AbortSignal | undefined;
}

function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function postForm(path: string, form: Record<string, string>, options: RequestOptions = {}): Promise<OAuthResponse> {
  const response = await fetch(`${AUTH_BASE_URL}/${path}`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    redirect: "error",
    signal: requestSignal(options.signal),
  });
  const body = asRecord(await response.json().catch(() => undefined)) ?? {};
  return { status: response.status, ok: response.ok, body };
}

function failure(action: string, { status, body }: OAuthResponse): ProviderError {
  const detail = textValue(body.error_description) ?? textValue(body.error);
  return new ProviderError(`${action} (HTTP ${status})${detail ? `: ${detail}` : ""}`, status);
}

function positiveSeconds(value: unknown, fallback: number): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : fallback;
}

function trustedSignInUrl(value: unknown): string | undefined {
  try {
    const url = new URL(textValue(value) ?? "");
    const trusted = SIGN_IN_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
    return url.protocol === "https:" && trusted ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function withUserCode(verificationUrl: string, userCode: string): string {
  const url = new URL(verificationUrl);
  url.searchParams.set("user_code", userCode);
  return url.toString();
}

export async function startSupergrokDeviceAuth(options: RequestOptions = {}): Promise<SupergrokDeviceAuth> {
  const response = await postForm("device/code", { client_id: CLIENT_ID, scope: SCOPE, referrer: "clai" }, options);
  if (!response.ok) throw failure("Could not start Grok sign-in", response);
  const deviceCode = textValue(response.body.device_code);
  const userCode = textValue(response.body.user_code);
  const verificationUrl = trustedSignInUrl(response.body.verification_uri);
  if (!deviceCode || !userCode || !/^[A-Za-z0-9-]+$/.test(userCode) || !verificationUrl) {
    throw new ProviderError("xAI returned an invalid device authorization response.");
  }
  return {
    deviceCode,
    userCode,
    verificationUrl,
    signInUrl: trustedSignInUrl(response.body.verification_uri_complete) ?? withUserCode(verificationUrl, userCode),
    expiresAt: Date.now() + positiveSeconds(response.body.expires_in, DEFAULT_LIFETIME_SECONDS) * 1000,
    intervalSeconds: positiveSeconds(response.body.interval, DEFAULT_POLL_SECONDS),
  };
}

function credentialFromResponse(body: Record<string, unknown>, previous?: SupergrokCredential): SupergrokCredential {
  const accessToken = textValue(body.access_token);
  const refreshToken = textValue(body.refresh_token) ?? previous?.refreshToken;
  if (!accessToken || !refreshToken) throw new ProviderError("xAI returned an incomplete token response.");
  const lifetime = positiveSeconds(body.expires_in, 0);
  return credentialFromTokens({
    accessToken,
    refreshToken,
    expiresAt: lifetime ? Date.now() + lifetime * 1000 : undefined,
    idToken: textValue(body.id_token),
  }, previous);
}

async function withIdentity(credential: SupergrokCredential, { signal }: RequestOptions): Promise<SupergrokCredential> {
  if (credential.email && credential.accountId) return credential;
  try {
    const response = await fetch(`${AUTH_BASE_URL}/userinfo`, {
      headers: { accept: "application/json", authorization: `Bearer ${credential.accessToken}` },
      redirect: "error",
      signal: requestSignal(signal),
    });
    const identity = response.ok ? asRecord(await response.json()) : undefined;
    return {
      ...credential,
      accountId: credential.accountId ?? textValue(identity?.sub),
      email: credential.email ?? textValue(identity?.email),
    };
  } catch {
    signal?.throwIfAborted();
    return credential;
  }
}

export async function pollSupergrokDeviceAuth(start: SupergrokDeviceAuth, options: RequestOptions = {}): Promise<SupergrokCredential> {
  const form = { grant_type: DEVICE_GRANT, client_id: CLIENT_ID, device_code: start.deviceCode };
  let intervalSeconds = start.intervalSeconds;
  while (Date.now() < start.expiresAt) {
    await delay(intervalSeconds * 1000, undefined, { signal: options.signal });
    const response = await postForm("token", form, options).catch(() => undefined);
    options.signal?.throwIfAborted();
    if (!response || response.status >= 500) continue;
    if (response.ok) return withIdentity(credentialFromResponse(response.body), options);
    const code = textValue(response.body.error) ?? "";
    if (code === "slow_down") intervalSeconds += SLOW_DOWN_SECONDS;
    else if (code !== "authorization_pending") {
      const message = TERMINAL_DEVICE_ERRORS[code];
      throw message ? new ProviderError(message, response.status) : failure("Grok sign-in failed", response);
    }
  }
  throw new ProviderError(TERMINAL_DEVICE_ERRORS.expired_token!);
}

export async function refreshSupergrokTokens(credential: SupergrokCredential): Promise<SupergrokCredential> {
  if (!credential.refreshToken) throw new ProviderError(`The Grok subscription session expired. ${SUPERGROK_SIGN_IN_HINT}`, 401);
  const response = await postForm("token", {
    grant_type: "refresh_token",
    refresh_token: credential.refreshToken,
    client_id: CLIENT_ID,
    ...(credential.principalType ? { principal_type: credential.principalType } : {}),
    ...(credential.principalId ? { principal_id: credential.principalId } : {}),
  });
  if (response.ok) return credentialFromResponse(response.body, credential);
  if (response.status === 400 || response.status === 401) {
    throw new ProviderError(`The Grok subscription session is no longer valid. ${SUPERGROK_SIGN_IN_HINT}`, 401);
  }
  if (response.status === 403) {
    throw new ProviderError("xAI refused Grok subscription access for this account. Check that its plan is active, or use an API key with the grok provider.", 403);
  }
  throw failure("Could not refresh the Grok subscription session", response);
}
