import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ANTIGRAVITY_DISPLAY_NAME } from "../provider-identity.js";
import {
  decodeAntigravityKeyringSecret,
  readAntigravityKeyringSecret,
} from "./antigravity-keyring.js";
import { antigravityFetch } from "./antigravity-transport.js";

export const ANTIGRAVITY_API_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
export const ANTIGRAVITY_CLI_VERSION = "1.6.2";
export const ANTIGRAVITY_CLI_CHANGELIST = "1050352594";
export const ANTIGRAVITY_DEFAULT_AUTH_METHOD = "consumer";

export const ANTIGRAVITY_OAUTH_AUTHORIZATION_URL = "https://accounts.google.com/o/oauth2/auth";
export const ANTIGRAVITY_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const ANTIGRAVITY_OAUTH_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
export const ANTIGRAVITY_OAUTH_MANUAL_REDIRECT_URI = "https://antigravity.google/oauth-callback";
export const ANTIGRAVITY_OAUTH_LOGIN_SCOPE = "https://www.googleapis.com/auth/flexible-api";
export const ANTIGRAVITY_OAUTH_TOKEN_SCOPE =
  "openid https://www.googleapis.com/auth/userinfo.email";
export const ANTIGRAVITY_OAUTH_REFRESH_SCOPE =
  "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs https://www.googleapis.com/auth/aicode";
export const ANTIGRAVITY_LOGIN_CLIENT_ID = "884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com";
export const ANTIGRAVITY_LOGIN_CLIENT_SECRET = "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";
export const ANTIGRAVITY_REFRESH_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
export const ANTIGRAVITY_REFRESH_CLIENT_SECRET = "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";

const GO_HTTP_USER_AGENT = "Go-http-client/1.1";

export class AntigravityAuthError extends Error {
  constructor(
    message: string,
    readonly status?: number | undefined,
    readonly detail?: string | undefined,
  ) {
    super(message);
    this.name = "AntigravityAuthError";
  }
}

export interface AntigravityCredential {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly authMethod: string;
}

export interface AntigravityCliToken extends AntigravityCredential {
  readonly email?: string | undefined;
}

export interface AntigravityOAuthTokens {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly expiresIn?: number | undefined;
  readonly idToken?: string | undefined;
  readonly email?: string | undefined;
  readonly scope?: string | undefined;
  readonly authMethod?: string | undefined;
}

export type AntigravityOAuthClient = "login" | "refresh";

export interface AntigravityOAuthRequestOptions {
  readonly fetcher?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly client?: AntigravityOAuthClient | undefined;
}

const OAUTH_CLIENTS: Readonly<
  Record<AntigravityOAuthClient, { readonly id: string; readonly secret: string }>
> = {
  login: { id: ANTIGRAVITY_LOGIN_CLIENT_ID, secret: ANTIGRAVITY_LOGIN_CLIENT_SECRET },
  refresh: { id: ANTIGRAVITY_REFRESH_CLIENT_ID, secret: ANTIGRAVITY_REFRESH_CLIENT_SECRET },
};

const refreshClientByToken = new Map<string, AntigravityOAuthClient>();
const MAX_REFRESH_CLIENT_CACHE = 32;

export function resetAntigravityRefreshClientCache(): void {
  refreshClientByToken.clear();
}

function refreshClientOrder(
  refreshToken: string,
  preferred: AntigravityOAuthClient | undefined,
): readonly AntigravityOAuthClient[] {
  const cached = preferred ?? refreshClientByToken.get(refreshToken);
  if (cached === "refresh") return ["refresh", "login"];
  return ["login", "refresh"];
}

function rememberRefreshClient(refreshToken: string, client: AntigravityOAuthClient): void {
  refreshClientByToken.delete(refreshToken);
  refreshClientByToken.set(refreshToken, client);
  while (refreshClientByToken.size > MAX_REFRESH_CLIENT_CACHE) {
    refreshClientByToken.delete(refreshClientByToken.keys().next().value!);
  }
}

function isUnauthorizedClient(error: unknown): boolean {
  return error instanceof AntigravityAuthError && error.detail === "unauthorized_client";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

export function antigravityOsType(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "windows";
  if (platform === "sunos") return "solaris";
  return platform;
}

export function antigravityArch(arch: string = process.arch): string {
  if (arch === "x64") return "amd64";
  if (arch === "ia32") return "386";
  return arch;
}

export function antigravityUserAgent(
  authMethod: string = ANTIGRAVITY_DEFAULT_AUTH_METHOD,
): string {
  const method = authMethod.trim() || ANTIGRAVITY_DEFAULT_AUTH_METHOD;
  return `antigravity/cli/${ANTIGRAVITY_CLI_VERSION} (aidev_client; os_type=${antigravityOsType()}; arch=${antigravityArch()}; cl=${ANTIGRAVITY_CLI_CHANGELIST}; auth_method=${method})`;
}

export function antigravityApiHeaders(
  accessToken: string,
  authMethod: string = ANTIGRAVITY_DEFAULT_AUTH_METHOD,
): Record<string, string> {
  const method = authMethod.trim() || ANTIGRAVITY_DEFAULT_AUTH_METHOD;
  return {
    "User-Agent": antigravityUserAgent(method),
    "Content-Type": "application/json",
    Authorization: `Bearer ${accessToken}`,
    "X-Aicode-Account-Track": method,
  };
}

export function antigravityDataDir(): string {
  return join(homedir(), ".gemini", "antigravity-cli");
}

export function antigravityTokenFilePath(): string {
  return join(antigravityDataDir(), "antigravity-oauth-token");
}

export function parseAntigravityExpiry(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e11 ? value : value * 1000;
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const normalized = value.trim().replace(/(\.\d{3})\d+/, "$1");
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function antigravityEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const email = value.trim();
  return email.length <= 254 && /^[^@\s\p{C}<>`]+@[^@\s\p{C}<>`]+$/u.test(email)
    ? email
    : undefined;
}

export function antigravityEmailFromUpgradeUri(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    for (const [key, param] of new URL(value).searchParams) {
      if (key.toLowerCase() === "email") {
        const email = antigravityEmail(param);
        if (email) return email;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function antigravityEmailFromIdToken(idToken: string | undefined): string | undefined {
  if (!idToken) return undefined;
  const part = idToken.split(".")[1];
  if (!part) return undefined;
  try {
    const claims = asRecord(JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
    return claims ? antigravityEmail(claims.email) : undefined;
  } catch {
    return undefined;
  }
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function parseAntigravityCliToken(
  raw: string,
  source: string,
): AntigravityCliToken {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AntigravityAuthError(
      `agy CLI sign-in at ${source} is not valid JSON. Run \`agy login\` again.`,
    );
  }
  const root = asRecord(parsed);
  const token = asRecord(root?.token);
  const accessToken = token ? pickString(token, "access_token") : undefined;
  if (!accessToken) {
    throw new AntigravityAuthError(
      `agy CLI sign-in at ${source} has no access token. Run \`agy login\` again.`,
    );
  }
  const refreshToken = token ? pickString(token, "refresh_token") : undefined;
  const expiresAt = parseAntigravityExpiry(token?.expiry);
  const email =
    (root ? pickString(root, "id_token_email") : undefined) ??
    antigravityEmailFromIdToken(token ? pickString(token, "id_token") : undefined);
  const authMethod =
    (root ? pickString(root, "auth_method") : undefined) ??
    ANTIGRAVITY_DEFAULT_AUTH_METHOD;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(email ? { email } : {}),
    authMethod,
  };
}

export function antigravityUnifiedTokenFilePath(): string {
  return join(antigravityDataDir(), "antigravity-oauth-token-unified");
}

async function readAntigravityTokenFileIfExists(
  path: string,
): Promise<AntigravityCliToken | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
  return parseAntigravityCliToken(raw, path);
}

export async function readAntigravityCliToken(
  path?: string,
): Promise<AntigravityCliToken> {
  if (path !== undefined) {
    const token = await readAntigravityTokenFileIfExists(path);
    if (token) return token;
    throw new AntigravityAuthError(
      `No agy CLI sign-in found at ${path}. Run \`agy login\` first.`,
    );
  }
  const keyringSecret = await readAntigravityKeyringSecret();
  let keyringError: unknown;
  if (keyringSecret) {
    try {
      return parseAntigravityCliToken(
        decodeAntigravityKeyringSecret(keyringSecret),
        "the OS keychain",
      );
    } catch (error) {
      keyringError = error;
    }
  }
  for (const candidate of [
    antigravityTokenFilePath(),
    antigravityUnifiedTokenFilePath(),
  ]) {
    const token = await readAntigravityTokenFileIfExists(candidate);
    if (token) return token;
  }
  if (keyringError) throw keyringError;
  throw new AntigravityAuthError(
    `No agy CLI sign-in found at ${antigravityTokenFilePath()} or in the OS keychain. Run \`agy login\` first.`,
  );
}

export function createAntigravityPkce(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function createAntigravityOAuthState(): string {
  return base64Url(randomBytes(16));
}

export function buildAntigravityLoginUrl(options: {
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
}): string {
  const params = new URLSearchParams();
  params.set("access_type", "offline");
  params.set("client_id", ANTIGRAVITY_LOGIN_CLIENT_ID);
  params.set("code_challenge", options.codeChallenge);
  params.set("code_challenge_method", "S256");
  params.set("prompt", "consent");
  params.set("redirect_uri", options.redirectUri);
  params.set("response_type", "code");
  params.set("scope", ANTIGRAVITY_OAUTH_LOGIN_SCOPE);
  params.set("state", options.state);
  return `${ANTIGRAVITY_OAUTH_AUTHORIZATION_URL}?${params.toString()}`;
}

export function antigravityCodeFromInput(input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const code = new URL(trimmed).searchParams.get("code");
      return code?.trim() || undefined;
    } catch {
      return undefined;
    }
  }
  if (trimmed.includes("code=")) {
    const params = new URLSearchParams(trimmed.replace(/^[^?]*\?/, ""));
    const code = params.get("code");
    if (code?.trim()) return code.trim();
  }
  return trimmed;
}

async function readOAuthPayload(response: Response): Promise<{
  payload: Record<string, unknown> | undefined;
  text: string;
}> {
  const text = await response.text().catch(() => "");
  let payload: Record<string, unknown> | undefined;
  try {
    payload = asRecord(JSON.parse(text));
  } catch {
    payload = undefined;
  }
  return { payload, text };
}

function oauthFailure(
  operation: string,
  response: Response,
  payload: Record<string, unknown> | undefined,
  text: string,
): AntigravityAuthError {
  const code = payload ? pickString(payload, "error") : undefined;
  const description = payload ? pickString(payload, "error_description") : undefined;
  const detail = [code, description].filter(Boolean).join(": ");
  const fallback = text.trim().slice(0, 300);
  const message =
    `${ANTIGRAVITY_DISPLAY_NAME} ${operation} failed (HTTP ${response.status})` +
    (detail || fallback ? `: ${detail || fallback}` : "");
  return new AntigravityAuthError(message, response.status, code ?? description);
}

async function requestAntigravityTokens(
  operation: string,
  params: readonly (readonly [string, string])[],
  options: AntigravityOAuthRequestOptions,
): Promise<AntigravityOAuthTokens> {
  options.signal?.throwIfAborted();
  const fetcher = options.fetcher ?? antigravityFetch;
  const body = new URLSearchParams();
  for (const [key, value] of [...params].sort(([left], [right]) => left.localeCompare(right))) {
    body.set(key, value);
  }
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetcher(ANTIGRAVITY_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": GO_HTTP_USER_AGENT,
    },
    body: body.toString(),
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  });
  const { payload, text } = await readOAuthPayload(response);
  if (!response.ok) throw oauthFailure(operation, response, payload, text);
  const accessToken = payload ? pickString(payload, "access_token") : undefined;
  if (!accessToken) {
    throw new AntigravityAuthError(
      `${ANTIGRAVITY_DISPLAY_NAME} ${operation} did not return an access token.`,
    );
  }
  const refreshToken = payload ? pickString(payload, "refresh_token") : undefined;
  const expiresInRaw = payload?.expires_in;
  const expiresIn =
    typeof expiresInRaw === "number" && Number.isFinite(expiresInRaw) && expiresInRaw > 0
      ? expiresInRaw
      : typeof expiresInRaw === "string" && Number(expiresInRaw) > 0
        ? Number(expiresInRaw)
        : undefined;
  const idToken = payload ? pickString(payload, "id_token") : undefined;
  const email = antigravityEmailFromIdToken(idToken);
  const scope = payload ? pickString(payload, "scope") : undefined;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn !== undefined
      ? { expiresIn, expiresAt: Date.now() + expiresIn * 1000 }
      : {}),
    ...(idToken ? { idToken } : {}),
    ...(email ? { email } : {}),
    ...(scope ? { scope } : {}),
  };
}

export function exchangeAntigravityAuthorizationCode(options: {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
} & AntigravityOAuthRequestOptions): Promise<AntigravityOAuthTokens> {
  return requestAntigravityTokens(
    "token exchange",
    [
      ["client_id", ANTIGRAVITY_LOGIN_CLIENT_ID],
      ["client_secret", ANTIGRAVITY_LOGIN_CLIENT_SECRET],
      ["code", options.code],
      ["code_verifier", options.codeVerifier],
      ["grant_type", "authorization_code"],
      ["redirect_uri", options.redirectUri],
      ["scope", ANTIGRAVITY_OAUTH_TOKEN_SCOPE],
    ],
    options,
  );
}

export async function refreshAntigravityToken(
  refreshToken: string,
  options: AntigravityOAuthRequestOptions = {},
): Promise<AntigravityOAuthTokens> {
  let lastError: unknown;
  for (const client of refreshClientOrder(refreshToken, options.client)) {
    try {
      const tokens = await requestAntigravityTokens(
        "token refresh",
        [
          ["client_id", OAUTH_CLIENTS[client].id],
          ["client_secret", OAUTH_CLIENTS[client].secret],
          ["grant_type", "refresh_token"],
          ["refresh_token", refreshToken],
          ["scope", ANTIGRAVITY_OAUTH_REFRESH_SCOPE],
        ],
        options,
      );
      rememberRefreshClient(refreshToken, client);
      return tokens;
    } catch (error) {
      lastError = error;
      if (!isUnauthorizedClient(error)) throw error;
    }
  }
  throw lastError;
}

export interface AntigravityUserProfile {
  readonly id?: string | undefined;
  readonly email?: string | undefined;
  readonly name?: string | undefined;
}

export async function fetchAntigravityUserInfo(
  accessToken: string,
  options: AntigravityOAuthRequestOptions = {},
): Promise<AntigravityUserProfile> {
  const fetcher = options.fetcher ?? antigravityFetch;
  const response = await fetcher(ANTIGRAVITY_OAUTH_USERINFO_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": GO_HTTP_USER_AGENT,
    },
    signal: options.signal ?? AbortSignal.timeout(30_000),
  });
  const { payload, text } = await readOAuthPayload(response);
  if (!response.ok) throw oauthFailure("userinfo request", response, payload, text);
  const id = payload ? pickString(payload, "id") : undefined;
  const email = payload ? antigravityEmail(payload.email) : undefined;
  const name = payload ? pickString(payload, "name") : undefined;
  return {
    ...(id ? { id } : {}),
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
  };
}
