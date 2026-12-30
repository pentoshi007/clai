import { homedir, platform } from "node:os";
import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import {
  linkedSsoClientRegistration,
  normalizeIdpScope,
  parseStoredExpiry,
  preferKiroSsoTokenFiles,
  readKiroIdeProfileArn,
  validateExternalIdpTokenEndpoint,
} from "./kiro-import-sources.js";
import {
  kiroCliUserAgent,
  kiroControlPlaneHeaders,
  kiroOidcHeaders,
  kiroSocialAuthHeaders,
  KIRO_CLI_ORIGIN,
  type KiroBearer,
} from "./kiro-identity.js";

export const KIRO_DEFAULT_REGION = "us-east-1";
export const KIRO_AUTH_SERVICE = "https://prod.us-east-1.auth.desktop.kiro.dev";
export const KIRO_START_URL = "https://view.awsapps.com/start";
export const KIRO_REDIRECT_URI = "kiro://kiro.kiroAgent/authenticate-success";
export const KIRO_KEY_PREFIX = "kiro:";

export const KIRO_CLI_PORTAL_URL = "https://app.kiro.dev/signin";
export const KIRO_CLI_REDIRECT_URI = "http://localhost:3128";
export const KIRO_CLI_REDIRECT_FROM = "kirocli";
export const KIRO_CLI_CALLBACK_PORT = 3128;
export const KIRO_CLI_CALLBACK_PATH = "/oauth/callback";
export const KIRO_CLI_SIGNIN_CALLBACK_PATH = "/signin/callback";
export const KIRO_DESKTOP_UA_VERSION = "0.7.45";

export const AWS_REGION_PATTERN = /^[a-z]{2}-[a-z]+-\d{1,2}$/;

const KIRO_API_REGION_MAP: Readonly<Record<string, string>> = {
  "us-west-1": "us-east-1",
  "us-west-2": "us-east-1",
  "us-east-2": "us-east-1",
  "ap-southeast-1": "us-east-1",
  "ap-southeast-2": "us-east-1",
  "ap-northeast-1": "us-east-1",
  "ap-south-1": "us-east-1",
  "eu-west-1": "eu-central-1",
  "eu-west-2": "eu-central-1",
  "eu-west-3": "eu-central-1",
  "eu-north-1": "eu-central-1",
  "eu-south-1": "eu-central-1",
  "eu-south-2": "eu-central-1",
  "eu-central-2": "eu-central-1",
};

export function assertValidAwsRegion(region?: string): string {
  const value = (region ?? KIRO_DEFAULT_REGION).trim().toLowerCase();
  if (!AWS_REGION_PATTERN.test(value)) {
    throw new Error(`Invalid AWS region: "${value}"`);
  }
  return value;
}

export function resolveKiroApiRegion(region?: string): string {
  const value = assertValidAwsRegion(region);
  return KIRO_API_REGION_MAP[value] ?? value;
}

export function resolveKiroRuntimeRegion(credential: {
  readonly region?: string | undefined;
  readonly profileArn?: string | undefined;
}): string {
  const arnRegion = credential.profileArn?.split(":")[3];
  if (arnRegion && AWS_REGION_PATTERN.test(arnRegion)) return arnRegion;
  return resolveKiroApiRegion(credential.region);
}

export type KiroAuthMethod =
  | "builder-id"
  | "idc"
  | "google"
  | "github"
  | "imported"
  | "api_key"
  | "external_idp";

export interface KiroCredential {
  accessToken: string;
  refreshToken?: string | undefined;
  profileArn?: string | undefined;
  expiresAt?: number | undefined;
  authMethod?: KiroAuthMethod | undefined;
  region?: string | undefined;
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  startUrl?: string | undefined;
  apiKey?: string | undefined;
  tokenEndpoint?: string | undefined;
  scope?: string | undefined;
}

export interface KiroDeviceAuthStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | undefined;
  expiresInSeconds: number;
  pollIntervalSeconds: number;
  clientId: string;
  clientSecret: string;
  region: string;
  startUrl: string;
  authMethod: "builder-id" | "idc";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function sha256Base64Url(str: string): string {
  return base64UrlEncode(createHash("sha256").update(str, "utf8").digest());
}

export function isKiroOAuthToken(value: string): boolean {
  return value.startsWith(KIRO_KEY_PREFIX);
}

export function isKiroRefreshToken(value: string): boolean {
  return value.trim().startsWith("aorAAAAAG");
}

export function encodeKiroKey(credential: KiroCredential): string {
  const payload = {
    a: credential.accessToken,
    r: credential.refreshToken ?? "",
    p: credential.profileArn ?? "",
    e: credential.expiresAt ?? 0,
    m: credential.authMethod ?? "builder-id",
    g: credential.region ?? KIRO_DEFAULT_REGION,
    c: credential.clientId ?? "",
    s: credential.clientSecret ?? "",
    u: credential.startUrl ?? "",
    k: credential.apiKey ?? "",
    ...(credential.tokenEndpoint ? { t: credential.tokenEndpoint } : {}),
    ...(credential.scope ? { o: credential.scope } : {}),
  };
  return (
    KIRO_KEY_PREFIX +
    Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  );
}

export function decodeKiroKey(value: string): KiroCredential | undefined {
  if (!isKiroOAuthToken(value)) return undefined;
  try {
    const raw = Buffer.from(
      value.slice(KIRO_KEY_PREFIX.length),
      "base64url",
    ).toString("utf8");
    const json = JSON.parse(raw) as {
      a?: unknown;
      r?: unknown;
      p?: unknown;
      e?: unknown;
      m?: unknown;
      g?: unknown;
      c?: unknown;
      s?: unknown;
      u?: unknown;
      k?: unknown;
      t?: unknown;
      o?: unknown;
    };
    if (typeof json?.a !== "string" && typeof json?.k !== "string") return undefined;
    return {
      accessToken: typeof json?.a === "string" ? json.a : "",
      refreshToken: typeof json?.r === "string" && json.r ? json.r : undefined,
      profileArn: typeof json?.p === "string" && json.p ? json.p : undefined,
      expiresAt: typeof json?.e === "number" && json.e > 0 ? json.e : undefined,
      authMethod:
        typeof json?.m === "string" ? (json.m as KiroAuthMethod) : undefined,
      region: typeof json?.g === "string" && json.g ? json.g : KIRO_DEFAULT_REGION,
      clientId: typeof json?.c === "string" && json.c ? json.c : undefined,
      clientSecret: typeof json?.s === "string" && json.s ? json.s : undefined,
      startUrl: typeof json?.u === "string" && json.u ? json.u : undefined,
      apiKey: typeof json?.k === "string" && json.k ? json.k : undefined,
      ...(typeof json?.t === "string" && json.t ? { tokenEndpoint: json.t } : {}),
      ...(typeof json?.o === "string" && json.o ? { scope: json.o } : {}),
    };
  } catch {
    return undefined;
  }
}

function kiroAwsJsonHeaders(target: string, accessToken: string, tokenType?: string): Record<string, string> {
  const userAgent = kiroCliUserAgent();
  return {
    "Content-Type": "application/x-amz-json-1.0",
    "X-Amz-Target": target,
    Accept: "application/json",
    "Accept-Encoding": "identity",
    "Amz-Sdk-Request": "attempt=1; max=3",
    "Amz-Sdk-Invocation-Id": randomUUID(),
    "User-Agent": userAgent,
    "X-Amz-User-Agent": userAgent,
    "x-amzn-kiro-origin": KIRO_CLI_ORIGIN,
    "x-amzn-codewhisperer-optout": "true",
    Authorization: `Bearer ${accessToken}`,
    ...(tokenType ? { TokenType: tokenType } : {}),
  };
}

function kiroCredentialTokenType(credential: KiroCredential): string | undefined {
  if (credential.authMethod === "api_key" && credential.apiKey) return "API_KEY";
  if (credential.authMethod === "external_idp") return "EXTERNAL_IDP";
  return undefined;
}

function kiroCredentialBearer(credential: KiroCredential): KiroBearer {
  return {
    accessToken:
      (credential.authMethod === "api_key" && credential.apiKey) || credential.accessToken,
    tokenType: kiroCredentialTokenType(credential),
  };
}

export async function registerOidcClient(
  region = KIRO_DEFAULT_REGION,
  issuerUrl = KIRO_START_URL,
): Promise<{
  clientId: string;
  clientSecret: string;
  clientSecretExpiresAt?: number | undefined;
}> {
  const safeRegion = assertValidAwsRegion(region);
  const endpoint = `https://oidc.${safeRegion}.amazonaws.com/client/register`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: kiroOidcHeaders(),
    body: JSON.stringify({
      clientName: "kiro-cli",
      clientType: "public",
      scopes: [
        "codewhisperer:conversations",
        "codewhisperer:analysis",
        "codewhisperer:completions",
      ],
      grantTypes: [
        "urn:ietf:params:oauth:grant-type:device_code",
        "refresh_token",
      ],
      issuerUrl,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to register OIDC client (${response.status}): ${errorText}`);
  }

  const json = asRecord(await response.json().catch(() => ({})));
  const clientId = typeof json?.clientId === "string" ? json.clientId : "";
  const clientSecret =
    typeof json?.clientSecret === "string" ? json.clientSecret : "";
  if (!clientId || !clientSecret) {
    throw new Error("Invalid OIDC client registration response");
  }

  const clientSecretExpiresAt =
    typeof json?.clientSecretExpiresAt === "number"
      ? json.clientSecretExpiresAt
      : undefined;

  return { clientId, clientSecret, clientSecretExpiresAt };
}

export async function startKiroDeviceAuth(
  options: {
    region?: string | undefined;
    startUrl?: string | undefined;
    authMethod?: "builder-id" | "idc" | undefined;
  } = {},
): Promise<KiroDeviceAuthStart> {
  const region = assertValidAwsRegion(options.region);
  const authMethod = options.authMethod ?? "builder-id";
  const startUrl = options.startUrl?.trim() || KIRO_START_URL;
  const client = await registerOidcClient(region, startUrl);

  const endpoint = `https://oidc.${region}.amazonaws.com/device_authorization`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: kiroOidcHeaders(),
    body: JSON.stringify({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      startUrl,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Failed to start Kiro device authorization (${response.status}): ${errorText}`,
    );
  }

  const json = asRecord(await response.json().catch(() => ({})));
  const deviceCode =
    typeof json?.deviceCode === "string" ? json.deviceCode : "";
  const userCode = typeof json?.userCode === "string" ? json.userCode : "";
  const verificationUri =
    typeof json?.verificationUri === "string" ? json.verificationUri : "";
  const verificationUriComplete =
    typeof json?.verificationUriComplete === "string"
      ? json.verificationUriComplete
      : undefined;

  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error("Invalid Kiro device authorization response");
  }

  const expiresInSeconds =
    typeof json?.expiresIn === "number" ? json.expiresIn : 600;
  const pollIntervalSeconds =
    typeof json?.interval === "number" ? Math.max(1, json.interval) : 5;

  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresInSeconds,
    pollIntervalSeconds,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    region,
    startUrl,
    authMethod,
  };
}

export async function pollKiroDeviceAuth(
  start: KiroDeviceAuthStart,
  options: {
    signal?: AbortSignal | undefined;
    onPending?: ((remainingSeconds: number) => void) | undefined;
  } = {},
): Promise<KiroCredential> {
  const deadline = Date.now() + start.expiresInSeconds * 1000;
  let interval = start.pollIntervalSeconds * 1000;
  const endpoint = `https://oidc.${start.region}.amazonaws.com/token`;

  for (;;) {
    if (options.signal?.aborted) {
      throw new Error("Kiro authentication cancelled");
    }

    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    if (remaining <= 0) {
      throw new Error("Kiro authentication code expired — start again");
    }

    options.onPending?.(remaining);

    const response = await fetch(endpoint, {
      method: "POST",
      headers: kiroOidcHeaders(),
      body: JSON.stringify({
        clientId: start.clientId,
        clientSecret: start.clientSecret,
        deviceCode: start.deviceCode,
        grantType: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      signal: AbortSignal.timeout(30_000),
    });

    const json = asRecord(await response.json().catch(() => ({})));

    if (response.ok && typeof json?.accessToken === "string") {
      const accessToken = json.accessToken;
      const refreshToken =
        typeof json?.refreshToken === "string" ? json.refreshToken : undefined;
      const expiresIn =
        typeof json?.expiresIn === "number" ? json.expiresIn : 3600;
      const expiresAt = Date.now() + expiresIn * 1000;

      let profileArn: string | undefined;
      try {
        profileArn = await discoverKiroProfileArn(accessToken, start.region);
      } catch {
        profileArn = undefined;
      }

      return {
        accessToken,
        refreshToken,
        profileArn,
        expiresAt,
        authMethod: start.authMethod,
        region: start.region,
        clientId: start.clientId,
        clientSecret: start.clientSecret,
        startUrl: start.startUrl,
      };
    }

    const error =
      typeof json?.error === "string" ? json.error : String(response.status);

    if (error === "authorization_pending") {
      await sleep(interval);
      continue;
    }

    if (error === "slow_down") {
      interval += 5_000;
      await sleep(interval);
      continue;
    }

    if (error === "expired_token" || error === "access_denied") {
      throw new Error(
        error === "access_denied"
          ? "Kiro authentication was denied"
          : "Kiro authentication code expired — start again",
      );
    }

    const description =
      typeof json?.error_description === "string" ? json.error_description : "";
    throw new Error(
      `Kiro authentication failed (${response.status})${description ? `: ${description}` : ""}`,
    );
  }
}

export async function startKiroSocialAuth(
  provider: "google" | "github",
): Promise<{ url: string; codeVerifier: string; state: string }> {
  const idp = provider === "google" ? "Google" : "Github";
  const codeVerifier = base64UrlEncode(randomBytes(32));
  const codeChallenge = sha256Base64Url(codeVerifier);
  const state = base64UrlEncode(randomBytes(16));

  const params = new URLSearchParams({
    idp,
    redirect_uri: KIRO_REDIRECT_URI,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
    prompt: "select_account",
  });

  const url = `${KIRO_AUTH_SERVICE}/login?${params.toString()}`;
  return { url, codeVerifier, state };
}

export async function exchangeKiroSocialCode(
  codeOrUrl: string,
  codeVerifier: string,
  provider: "google" | "github" = "google",
): Promise<KiroCredential> {
  let code = codeOrUrl.trim().replace(/^['"]|['"]$/g, "");
  if (code.includes("error=")) {
    try {
      const parsedUrl = new URL(code);
      const desc = parsedUrl.searchParams.get("error_description") || parsedUrl.searchParams.get("error");
      if (desc) throw new Error(desc);
    } catch (e) {
      if (e instanceof Error && !e.message.includes("Invalid URL")) throw e;
    }
    const errorMatch = /[?&]error=([^&#\s]+)/.exec(code);
    const descMatch = /[?&]error_description=([^&#\s]+)/.exec(code);
    const err = errorMatch?.[1] ? decodeURIComponent(errorMatch[1].replace(/\+/g, " ")) : "authentication_failed";
    const desc = descMatch?.[1] ? decodeURIComponent(descMatch[1].replace(/\+/g, " ")) : err;
    throw new Error(desc);
  }
  if (code.includes("code=")) {
    try {
      const parsedUrl = new URL(code);
      const c = parsedUrl.searchParams.get("code");
      if (c) code = c.trim();
    } catch {
      const match = /[?&]code=([^&#\s]+)/.exec(code);
      if (match?.[1]) {
        code = decodeURIComponent(match[1]).trim();
      } else {
        const direct = /^code=([^&#\s]+)/.exec(code);
        if (direct?.[1]) code = decodeURIComponent(direct[1]).trim();
      }
    }
  }

  const endpoint = `${KIRO_AUTH_SERVICE}/oauth/token`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "Accept-Encoding": "identity",
      "User-Agent": kiroDesktopUserAgent(),
    },
    body: JSON.stringify({
      code,
      code_verifier: codeVerifier,
      redirect_uri: KIRO_REDIRECT_URI,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Kiro social token exchange failed (${response.status}): ${errorText}`);
  }

  const json = asRecord(await response.json().catch(() => ({})));
  const accessToken =
    typeof json?.accessToken === "string" ? json.accessToken : "";
  if (!accessToken) {
    throw new Error("Invalid token response from Kiro auth service");
  }

  const refreshToken =
    typeof json?.refreshToken === "string" ? json.refreshToken : undefined;
  const profileArn =
    typeof json?.profileArn === "string" ? json.profileArn : undefined;
  const expiresIn = typeof json?.expiresIn === "number" ? json.expiresIn : 3600;

  return {
    accessToken,
    refreshToken,
    profileArn,
    expiresAt: Date.now() + expiresIn * 1000,
    authMethod: provider,
    region: KIRO_DEFAULT_REGION,
  };
}

export interface KiroSocialCallbackHandle {
  readonly port: number;
  close(): void;
}

export async function listenForKiroSocialCallback(options: {
  onCode: (urlOrCode: string) => void;
  signal?: AbortSignal | undefined;
}): Promise<KiroSocialCallbackHandle> {
  const { createServer } = await import("node:http");
  const { writeFile, unlink, mkdir } = await import("node:fs/promises");
  const home = homedir();
  const claiDir = join(home, ".clai");
  await mkdir(claiDir, { recursive: true }).catch(() => {});
  const portFile = join(claiDir, "kiro-pending-callback.json");

  let closed = false;
  const server = createServer((req, res) => {
    const host = req.headers.host || "127.0.0.1";
    const parsed = new URL(req.url || "/", `http://${host}`);
    if (parsed.pathname === "/callback" || parsed.pathname === "/kiro-callback") {
      const urlParam = parsed.searchParams.get("url") || parsed.searchParams.get("code");
      if (urlParam) {
        options.onCode(urlParam);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><body style="font-family:system-ui,-apple-system,sans-serif;background:#18181b;color:#f4f4f5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;padding:32px;background:#27272a;border-radius:12px;border:1px solid #3f3f46;box-shadow:0 10px 25px rgba(0,0,0,0.5);max-width:400px;"><h2 style="color:#22c55e;margin-top:0;">Kiro AI Authenticated</h2><p style="color:#a1a1aa;line-height:1.5;">You can close this tab and return to clai.</p></div></body></html>`,
        );
        return;
      }
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => resolve());
    server.once("error", reject);
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  await writeFile(
    portFile,
    JSON.stringify({ port, pid: process.pid, createdAt: Date.now() }),
    "utf8",
  ).catch(() => {});

  if (platform() === "linux") {
    try {
      await ensureLinuxSchemeHandler();
    } catch {}
  }

  const close = () => {
    if (closed) return;
    closed = true;
    server.close();
    unlink(portFile).catch(() => {});
  };

  if (options.signal) {
    options.signal.addEventListener("abort", close, { once: true });
  }

  return { port, close };
}

async function ensureLinuxSchemeHandler(): Promise<void> {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const { execFile } = await import("node:child_process");
  const home = homedir();
  const binDir = join(home, ".local", "bin");
  const appDir = join(home, ".local", "share", "applications");
  await mkdir(binDir, { recursive: true }).catch(() => {});
  await mkdir(appDir, { recursive: true }).catch(() => {});

  const scriptPath = join(binDir, "clai-kiro-auth");
  const desktopPath = join(appDir, "kiro-scheme-handler.desktop");

  const scriptContent = [
    "#!/bin/sh",
    'FILE="$HOME/.clai/kiro-pending-callback.json"',
    'if [ -f "$FILE" ]; then',
    '  PORT=$(grep -o \'"port":[0-9]*\' "$FILE" | cut -d: -f2)',
    '  if [ -n "$PORT" ]; then',
    '    ARG="$1"',
    '    node -e \'const http = require("node:http"); const u = new URL("http://127.0.0.1:" + process.argv[1] + "/callback?url=" + encodeURIComponent(process.argv[2])); http.get(u, () => process.exit(0)).on("error", () => process.exit(0));\' "$PORT" "$ARG" 2>/dev/null || curl -s -m 3 "http://127.0.0.1:${PORT}/callback?url=$(node -e \'console.log(encodeURIComponent(process.argv[1]))\' "$ARG" 2>/dev/null || echo "$ARG")" >/dev/null 2>&1',
    "  fi",
    "fi",
  ].join("\n") + "\n";

  await writeFile(scriptPath, scriptContent, { mode: 0o755 });

  const desktopContent = [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Kiro Scheme Handler",
    `Exec=${scriptPath} %u`,
    "StartupNotify=false",
    "NoDisplay=true",
    "MimeType=x-scheme-handler/kiro;",
  ].join("\n") + "\n";

  await writeFile(desktopPath, desktopContent, "utf8");

  await new Promise<void>((resolve) => {
    execFile(
      "gio",
      ["mime", "x-scheme-handler/kiro", "kiro-scheme-handler.desktop"],
      () => resolve(),
    );
  }).catch(() => {});
}

function kiroMachineFingerprint(): string {
  const seed =
    process.env.USER || process.env.USERNAME || process.env.HOME || "clai";
  return createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 16);
}

export function kiroDesktopUserAgent(): string {
  return `KiroIDE-${KIRO_DESKTOP_UA_VERSION}-${kiroMachineFingerprint()}`;
}

export function isHeadlessEnvironment(): boolean {
  if (process.env.CLAI_NO_BROWSER || process.env.BROWSER === "none") return true;
  if (process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY) {
    return true;
  }
  if (platform() === "linux") {
    return !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  }
  return false;
}

export interface KiroCliAuthorizationFlow {
  authorizeUrl: string;
  codeVerifier: string;
  state: string;
}

export function createKiroCliAuthorizationFlow(): KiroCliAuthorizationFlow {
  const codeVerifier = base64UrlEncode(randomBytes(32));
  const codeChallenge = sha256Base64Url(codeVerifier);
  const state = randomBytes(16).toString("hex");

  const params = new URLSearchParams({
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    redirect_uri: KIRO_CLI_REDIRECT_URI,
    redirect_from: KIRO_CLI_REDIRECT_FROM,
  });

  return {
    authorizeUrl: `${KIRO_CLI_PORTAL_URL}?${params.toString()}`,
    codeVerifier,
    state,
  };
}

export interface KiroCliCallback {
  code: string;
  loginOption: string;
  state?: string | undefined;
  path: string;
}

export function parseKiroCliCallback(input: string): KiroCliCallback {
  const value = input.trim();
  if (!value) {
    throw new Error("missing Kiro callback URL");
  }

  let path = KIRO_CLI_CALLBACK_PATH;
  let query = value;

  const urlMatch = /^https?:\/\/[^/]+(\/[^?]*)?(\?.*)?$/i.exec(value);
  const bareHostMatch = /^(?:localhost|127\.0\.0\.1)(?::\d+)?(\/[^?]*)?(\?.*)?$/i.exec(
    value,
  );

  if (urlMatch) {
    path = urlMatch[1] || KIRO_CLI_CALLBACK_PATH;
    query = (urlMatch[2] || "").replace(/^\?/, "");
  } else if (bareHostMatch) {
    path = bareHostMatch[1] || KIRO_CLI_CALLBACK_PATH;
    query = (bareHostMatch[2] || "").replace(/^\?/, "");
  } else if (value.includes("?")) {
    const idx = value.indexOf("?");
    path = value.slice(0, idx) || KIRO_CLI_CALLBACK_PATH;
    query = value.slice(idx + 1);
  }

  const queryNoHash = query.split("#")[0] ?? "";
  const pairs = new URLSearchParams(queryNoHash);

  const error = pairs.get("error");
  if (error) {
    const desc = pairs.get("error_description") || error;
    throw new Error(`Kiro login failed: ${desc}`);
  }

  const code = pairs.get("code");
  if (!code) {
    throw new Error("missing Kiro authorization code");
  }

  const loginOption = pairs.get("login_option");
  if (!loginOption) {
    throw new Error(
      "missing Kiro login_option — paste the complete redirect URL from the browser address bar",
    );
  }

  const state = pairs.get("state") || undefined;

  return { code, loginOption, state, path };
}

export async function exchangeKiroPortalCode(
  callback: KiroCliCallback,
  codeVerifier: string,
): Promise<KiroCredential> {
  const redirectUri = `${KIRO_CLI_REDIRECT_URI}${callback.path}?login_option=${callback.loginOption}`;
  const endpoint = `${KIRO_AUTH_SERVICE}/oauth/token`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: kiroSocialAuthHeaders(),
    body: JSON.stringify({
      code: callback.code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
      invitation_code: null,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Kiro portal token exchange failed (${response.status}): ${errorText}`,
    );
  }

  const json = asRecord(await response.json().catch(() => ({})));
  const accessToken =
    typeof json?.accessToken === "string" ? json.accessToken : "";
  if (!accessToken) {
    throw new Error("Invalid token response from Kiro auth service");
  }

  const refreshToken =
    typeof json?.refreshToken === "string" ? json.refreshToken : undefined;
  const profileArn =
    typeof json?.profileArn === "string" ? json.profileArn : undefined;
  const expiresIn = typeof json?.expiresIn === "number" ? json.expiresIn : 3600;

  return {
    accessToken,
    refreshToken,
    profileArn,
    expiresAt: Date.now() + expiresIn * 1000,
    authMethod: callback.loginOption === "google" || callback.loginOption === "github"
      ? callback.loginOption
      : "imported",
    region: KIRO_DEFAULT_REGION,
  };
}

export interface KiroCliCallbackServer {
  readonly port: number;
  readonly promise: Promise<KiroCliCallback>;
  close(): void;
}

export function listenForKiroCliCallback(options: {
  expectedState: string;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}): KiroCliCallbackServer {
  const timeoutMs = options.timeoutMs ?? 300_000;

  let resolvePromise!: (cb: KiroCliCallback) => void;
  let rejectPromise!: (err: Error) => void;
  const promise = new Promise<KiroCliCallback>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });

  let settled = false;
  let server: ReturnType<typeof createServer> | undefined;

  const finish = (err?: Error, cb?: KiroCliCallback): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server?.close();
    if (err) rejectPromise(err);
    else if (cb) resolvePromise(cb);
  };

  const timer = setTimeout(() => {
    finish(new Error("Kiro login timed out waiting for browser callback"));
  }, timeoutMs);
  if (typeof timer.unref === "function") timer.unref();

  server = createServer((req, res) => {
    const host = req.headers.host || `localhost:${KIRO_CLI_CALLBACK_PORT}`;
    let parsed: URL;
    try {
      parsed = new URL(req.url || "/", `http://${host}`);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad request");
      return;
    }

    const pathname = parsed.pathname;
    if (
      pathname !== KIRO_CLI_CALLBACK_PATH &&
      pathname !== KIRO_CLI_SIGNIN_CALLBACK_PATH &&
      pathname !== "/"
    ) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }

    const fullInput = `${pathname}${parsed.search}`;

    let callback: KiroCliCallback;
    try {
      callback = parseKiroCliCallback(fullInput);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body style="font-family:system-ui,-apple-system,sans-serif;background:#18181b;color:#f4f4f5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;padding:32px;background:#27272a;border-radius:12px;border:1px solid #3f3f46;max-width:420px;"><h2 style="color:#ef4444;margin-top:0;">Kiro login failed</h2><p style="color:#a1a1aa;line-height:1.5;">${msg.replace(/</g, "&lt;")}</p><p style="color:#71717a;font-size:13px;">Return to clai and try again.</p></div></body></html>`,
      );
      finish(err instanceof Error ? err : new Error(msg));
      return;
    }

    if (options.expectedState && callback.state && callback.state !== options.expectedState) {
      const err = new Error(
        "Kiro login state mismatch (possible CSRF). Please try again.",
      );
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body style="font-family:system-ui,-apple-system,sans-serif;background:#18181b;color:#f4f4f5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;padding:32px;background:#27272a;border-radius:12px;border:1px solid #3f3f46;max-width:420px;"><h2 style="color:#ef4444;margin-top:0;">Kiro login failed</h2><p style="color:#a1a1aa;line-height:1.5;">State mismatch. Return to clai and try again.</p></div></body></html>`,
      );
      finish(err);
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><html><body style="font-family:system-ui,-apple-system,sans-serif;background:#18181b;color:#f4f4f5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;padding:32px;background:#27272a;border-radius:12px;border:1px solid #3f3f46;max-width:420px;"><h2 style="color:#22c55e;margin-top:0;">Kiro AI Authenticated</h2><p style="color:#a1a1aa;line-height:1.5;">You can close this tab and return to clai.</p></div></body></html>`,
    );
    finish(undefined, callback);
  });

  server.once("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      finish(
        new Error(
          `Port ${KIRO_CLI_CALLBACK_PORT} is in use — close the other app or use device-code sign-in instead.`,
        ),
      );
    } else {
      finish(err);
    }
  });

  server.listen(KIRO_CLI_CALLBACK_PORT, "127.0.0.1");

  if (options.signal) {
    options.signal.addEventListener(
      "abort",
      () => finish(new Error("Kiro authentication cancelled")),
      { once: true },
    );
  }

  return {
    port: KIRO_CLI_CALLBACK_PORT,
    promise,
    close() {
      finish(new Error("Kiro authentication cancelled"));
    },
  };
}

export interface KiroRefreshOptions {
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  region?: string | undefined;
  profileArn?: string | undefined;
  startUrl?: string | undefined;
  authMethod?: KiroAuthMethod | undefined;
  tokenEndpoint?: string | undefined;
  scope?: string | undefined;
}

export class KiroRefreshError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reauthRequired: boolean,
  ) {
    super(message);
    this.name = "KiroRefreshError";
  }
}

const UNRECOVERABLE_REFRESH =
  /invalid_grant|InvalidGrantException|ExpiredTokenException|invalid_client|InvalidClientException|UnauthorizedClientException/i;

async function refreshFailure(response: Response): Promise<KiroRefreshError> {
  const errorText = await response.text().catch(() => "");
  const reauthRequired =
    UNRECOVERABLE_REFRESH.test(errorText) ||
    response.status === 400 ||
    response.status === 401;
  const hint = reauthRequired ? " — run `clai auth kiro` to sign in again" : "";
  return new KiroRefreshError(
    `Kiro token refresh failed (${response.status})${hint}: ${errorText.slice(0, 300)}`,
    response.status,
    reauthRequired,
  );
}

async function refreshViaOidc(
  refreshToken: string,
  options: KiroRefreshOptions & { clientId: string; clientSecret: string },
): Promise<KiroCredential> {
  const safeRegion = assertValidAwsRegion(options.region);
  const response = await fetch(`https://oidc.${safeRegion}.amazonaws.com/token`, {
    method: "POST",
    headers: kiroOidcHeaders(),
    body: JSON.stringify({
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      refreshToken,
      grantType: "refresh_token",
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw await refreshFailure(response);

  const json = asRecord(await response.json().catch(() => ({})));
  const accessToken =
    typeof json?.accessToken === "string" ? json.accessToken : "";
  if (!accessToken) {
    throw new Error("Invalid token refresh response from AWS OIDC");
  }
  const expiresIn =
    typeof json?.expiresIn === "number" ? json.expiresIn : 3600;
  const profileArn =
    options.profileArn ??
    await discoverKiroProfileArn(accessToken, safeRegion).catch(() => undefined);

  return {
    accessToken,
    refreshToken:
      typeof json?.refreshToken === "string" ? json.refreshToken : refreshToken,
    profileArn,
    expiresAt: Date.now() + expiresIn * 1000,
    authMethod: options.authMethod ?? "builder-id",
    region: safeRegion,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    startUrl: options.startUrl,
  };
}

async function refreshViaSocial(
  refreshToken: string,
  options: KiroRefreshOptions,
): Promise<KiroCredential> {
  const response = await fetch(`${KIRO_AUTH_SERVICE}/refreshToken`, {
    method: "POST",
    headers: kiroSocialAuthHeaders(),
    body: JSON.stringify({ refreshToken }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw await refreshFailure(response);

  const json = asRecord(await response.json().catch(() => ({})));
  const accessToken =
    typeof json?.accessToken === "string" ? json.accessToken : "";
  if (!accessToken) {
    throw new Error("Invalid token refresh response from Kiro service");
  }
  const expiresIn = typeof json?.expiresIn === "number" ? json.expiresIn : 3600;

  return {
    accessToken,
    refreshToken:
      typeof json?.refreshToken === "string" ? json.refreshToken : refreshToken,
    profileArn:
      typeof json?.profileArn === "string" ? json.profileArn : options.profileArn,
    expiresAt: Date.now() + expiresIn * 1000,
    authMethod: options.authMethod ?? "imported",
    region: options.region ?? KIRO_DEFAULT_REGION,
  };
}

function usesSocialRefresh(authMethod: KiroAuthMethod | undefined): boolean {
  return authMethod === "google" || authMethod === "github";
}

async function refreshViaExternalIdp(
  refreshToken: string,
  options: KiroRefreshOptions,
): Promise<KiroCredential> {
  if (!options.clientId || !options.tokenEndpoint) {
    throw new KiroRefreshError(
      "Kiro external IdP credential is missing clientId or tokenEndpoint — sign in again in Kiro and re-import",
      400,
      true,
    );
  }
  const endpoint = validateExternalIdpTokenEndpoint(options.tokenEndpoint);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: options.clientId,
    refresh_token: refreshToken,
    ...(options.scope ? { scope: options.scope } : {}),
  });
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw await refreshFailure(response);
  const json = asRecord(await response.json().catch(() => ({})));
  const accessToken =
    typeof json?.access_token === "string" ? json.access_token : "";
  if (!accessToken) {
    throw new Error("Invalid token refresh response from external identity provider");
  }
  const expiresIn = typeof json?.expires_in === "number" ? json.expires_in : 3600;
  return {
    accessToken,
    refreshToken:
      typeof json?.refresh_token === "string" ? json.refresh_token : refreshToken,
    profileArn: options.profileArn,
    expiresAt: Date.now() + expiresIn * 1000,
    authMethod: "external_idp",
    region: options.region ?? KIRO_DEFAULT_REGION,
    clientId: options.clientId,
    tokenEndpoint: endpoint,
    scope: options.scope,
  };
}

export async function refreshKiroToken(
  refreshToken: string,
  options: KiroRefreshOptions = {},
): Promise<KiroCredential> {
  if (options.authMethod === "external_idp") {
    return refreshViaExternalIdp(refreshToken, options);
  }
  const { clientId, clientSecret } = options;
  if (!clientId || !clientSecret || usesSocialRefresh(options.authMethod)) {
    return refreshViaSocial(refreshToken, options);
  }
  try {
    return await refreshViaOidc(refreshToken, { ...options, clientId, clientSecret });
  } catch (error) {
    const canTrySocial =
      options.authMethod === "imported" &&
      error instanceof KiroRefreshError &&
      error.reauthRequired;
    if (!canTrySocial) throw error;
    return refreshViaSocial(refreshToken, options);
  }
}

const KIRO_PROFILE_REGIONS = ["us-east-1", "eu-central-1"] as const;

export async function discoverKiroProfileArn(
  accessToken: string,
  region: string | undefined,
): Promise<string | undefined> {
  const regions = [...new Set([
    ...(region && AWS_REGION_PATTERN.test(region) ? [region] : []),
    ...KIRO_PROFILE_REGIONS,
  ])];
  for (const candidate of regions) {
    const profileArn = await listAvailableProfiles(accessToken, candidate)
      .catch(() => undefined);
    if (profileArn) return profileArn;
  }
  return undefined;
}

function kiroProfileRequests(accessToken: string, region: string): KiroSignedRequest[] {
  return [
    {
      url: `https://management.${resolveKiroApiRegion(region)}.kiro.dev/`,
      headers: kiroControlPlaneHeaders("ListAvailableProfiles", { accessToken }, 3),
    },
    {
      url: `https://codewhisperer.${region}.amazonaws.com`,
      headers: kiroAwsJsonHeaders(
        "AmazonCodeWhispererService.ListAvailableProfiles",
        accessToken,
      ),
    },
  ];
}

function kiroProfileArnOf(profile: unknown): string | undefined {
  const record = asRecord(profile);
  return optionalString(record?.arn) ?? optionalString(record?.profileArn);
}

async function fetchKiroProfileArn(
  request: KiroSignedRequest,
  region: string,
): Promise<string | undefined> {
  const response = await fetch(request.url, {
    method: "POST",
    headers: request.headers,
    body: "{}",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return undefined;
  const json = asRecord(await response.json().catch(() => ({})));
  const profiles = Array.isArray(json?.profiles) ? json.profiles : [];
  const arns = profiles.map(kiroProfileArnOf);
  return arns.find((arn) => arn?.split(":")[3] === region) ?? arns[0];
}

export async function listAvailableProfiles(
  accessToken: string,
  region = KIRO_DEFAULT_REGION,
): Promise<string | undefined> {
  const safeRegion = assertValidAwsRegion(region);
  for (const request of kiroProfileRequests(accessToken, safeRegion)) {
    const profileArn = await fetchKiroProfileArn(request, safeRegion).catch(() => undefined);
    if (profileArn) return profileArn;
  }
  return undefined;
}

export async function listAvailableApiKeyModels(
  apiKey: string,
  region = KIRO_DEFAULT_REGION,
): Promise<string[]> {
  const models = await listKiroModelsDetailed({
    accessToken: apiKey,
    apiKey,
    authMethod: "api_key",
    region,
  });
  return models.map((model) => model.modelId);
}

export async function validateKiroApiKey(
  apiKey: string,
  region = KIRO_DEFAULT_REGION,
): Promise<boolean> {
  try {
    const models = await listAvailableApiKeyModels(apiKey, region);
    return models.length > 0;
  } catch {
    return false;
  }
}

export async function candidateKiroCredentialPaths(): Promise<string[]> {
  const home = homedir();
  const os = platform();
  const paths: string[] = [
    join(home, ".kiro", "auth.json"),
    join(home, ".kiro", "credentials.json"),
  ];

  if (os === "darwin") {
    paths.push(
      join(home, "Library", "Application Support", "Kiro", "auth.json"),
      join(home, "Library", "Application Support", "kiro-desktop", "auth.json"),
    );
  } else if (os === "linux") {
    paths.push(
      join(home, ".config", "kiro", "auth.json"),
      join(home, ".config", "kiro-desktop", "auth.json"),
    );
  } else if (os === "win32") {
    const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
    paths.push(
      join(appData, "Kiro", "auth.json"),
      join(appData, "kiro-desktop", "auth.json"),
    );
  }

  const ssoCacheDir = join(home, ".aws", "sso", "cache");
  try {
    const files = await readdir(ssoCacheDir);
    for (const file of preferKiroSsoTokenFiles(files)) {
      paths.push(join(ssoCacheDir, file));
    }
  } catch {}

  return paths;
}

export async function readKiroStoredAuth(): Promise<KiroCredential | undefined> {
  const paths = await candidateKiroCredentialPaths();
  for (const path of paths) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path, "utf8"));
    } catch {
      continue;
    }
    const rec = asRecord(parsed);
    if (!rec) continue;

    const accessToken =
      typeof rec.accessToken === "string"
        ? rec.accessToken
        : typeof rec.access_token === "string"
          ? rec.access_token
          : "";
    const refreshToken =
      typeof rec.refreshToken === "string"
        ? rec.refreshToken
        : typeof rec.refresh_token === "string"
          ? rec.refresh_token
          : undefined;

    if (!accessToken && !refreshToken) continue;

    const provider =
      typeof rec.provider === "string" ? rec.provider.toLowerCase() : "";
    const externalIdp =
      provider === "externalidp" ||
      (typeof rec.authMethod === "string" &&
        rec.authMethod.toLowerCase() === "external_idp");
    const socialProvider =
      provider === "google" || provider === "github" ? provider : undefined;
    const linked = externalIdp || socialProvider
      ? undefined
      : await linkedSsoClientRegistration(path, rec);
    const clientId =
      linked?.clientId ??
      (typeof rec.clientId === "string"
        ? rec.clientId
        : typeof rec.client_id === "string"
          ? rec.client_id
          : undefined);
    const clientSecret =
      linked?.clientSecret ??
      (typeof rec.clientSecret === "string"
        ? rec.clientSecret
        : typeof rec.client_secret === "string"
          ? rec.client_secret
          : undefined);
    const region =
      typeof rec.region === "string" && AWS_REGION_PATTERN.test(rec.region)
        ? rec.region
        : KIRO_DEFAULT_REGION;
    const storedProfileArn =
      typeof rec.profileArn === "string"
        ? rec.profileArn
        : typeof rec.profile_arn === "string"
          ? rec.profile_arn
          : undefined;
    const profileArn = storedProfileArn ?? await readKiroIdeProfileArn();
    const startUrl =
      typeof rec.startUrl === "string"
        ? rec.startUrl
        : typeof rec.start_url === "string"
          ? rec.start_url
          : undefined;

    const expiresAt =
      parseStoredExpiry(rec.expiresAt) ?? parseStoredExpiry(rec.expires_at);
    const authMethod: KiroAuthMethod = externalIdp
      ? "external_idp"
      : socialProvider ?? (clientId && clientSecret ? "builder-id" : "imported");

    return {
      accessToken,
      refreshToken,
      profileArn,
      expiresAt,
      region,
      clientId,
      clientSecret: externalIdp ? undefined : clientSecret,
      startUrl,
      authMethod,
      ...(externalIdp && typeof rec.tokenEndpoint === "string"
        ? { tokenEndpoint: rec.tokenEndpoint }
        : {}),
      ...(externalIdp ? { scope: normalizeIdpScope(rec.scopes ?? rec.scope) } : {}),
    };
  }

  const home = homedir();
  const os = platform();
  const sqlitePaths: string[] = [
    join(home, ".local", "share", "kiro-cli", "data.sqlite3"),
    join(home, ".config", "kiro-cli", "data.sqlite3"),
    join(home, ".config", "kiro", "data.sqlite3"),
    join(home, ".kiro", "data.sqlite3"),
  ];
  if (os === "darwin") {
    sqlitePaths.push(
      join(home, "Library", "Application Support", "kiro-cli", "data.sqlite3"),
      join(home, "Library", "Application Support", "Kiro", "data.sqlite3"),
    );
  } else if (os === "win32") {
    const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
    sqlitePaths.push(
      join(appData, "kiro-cli", "data.sqlite3"),
      join(appData, "Kiro", "data.sqlite3"),
    );
  }

  for (const dbPath of sqlitePaths) {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db.prepare("SELECT key, value FROM auth_kv").all() as { key: string; value: string }[];
        const byKey = new Map(rows.map((r) => [r.key, r.value]));

        const tokenKeys = [
          "kirocli:social:token",
          "kirocli:oidc:token",
          "kirocli:odic:token",
          "codewhisperer:oidc:token",
          "codewhisperer:odic:token",
        ];
        const deviceKeys = [
          "kirocli:oidc:device-registration",
          "kirocli:odic:device-registration",
          "codewhisperer:oidc:device-registration",
          "codewhisperer:odic:device-registration",
        ];

        const tokenKey = tokenKeys.find((k) => byKey.get(k));
        if (!tokenKey) continue;
        const tokenRaw = byKey.get(tokenKey)!;
        const socialToken = tokenKey.includes(":social:");
        const deviceRaw = socialToken
          ? undefined
          : deviceKeys.map((k) => byKey.get(k)).find((v) => v);

        try {
          const parsed = JSON.parse(tokenRaw) as Record<string, unknown>;
          const device = deviceRaw
            ? (JSON.parse(deviceRaw) as Record<string, unknown>)
            : undefined;

          const accessToken =
            typeof parsed.access_token === "string"
              ? parsed.access_token
              : typeof parsed.accessToken === "string"
                ? parsed.accessToken
                : "";
          const refreshToken =
            typeof parsed.refresh_token === "string"
              ? parsed.refresh_token
              : typeof parsed.refreshToken === "string"
                ? parsed.refreshToken
                : undefined;
          if (!accessToken && !refreshToken) continue;

          let expiresAt: number | undefined;
          if (typeof parsed.expires_at === "number") expiresAt = parsed.expires_at;
          else if (typeof parsed.expiresAt === "number") expiresAt = parsed.expiresAt;
          else if (typeof parsed.expires_at === "string") expiresAt = Date.parse(parsed.expires_at);

          const profileArn =
            typeof parsed.profile_arn === "string"
              ? parsed.profile_arn
              : typeof parsed.profileArn === "string"
                ? parsed.profileArn
                : undefined;

          const clientId =
            (typeof parsed.clientId === "string" && parsed.clientId) ||
            (typeof parsed.client_id === "string" && parsed.client_id) ||
            (typeof device?.clientId === "string" && device.clientId) ||
            (typeof device?.client_id === "string" && device.client_id) ||
            undefined;
          const clientSecret =
            (typeof parsed.clientSecret === "string" && parsed.clientSecret) ||
            (typeof parsed.client_secret === "string" && parsed.client_secret) ||
            (typeof device?.clientSecret === "string" && device.clientSecret) ||
            (typeof device?.client_secret === "string" && device.client_secret) ||
            undefined;

          const provider =
            typeof parsed.provider === "string"
              ? parsed.provider.toLowerCase()
              : undefined;
          const authMethod: KiroAuthMethod =
            provider === "google" || provider === "github"
              ? provider
              : clientId && clientSecret
                ? "builder-id"
                : "imported";

          const storedRegion = [parsed.region, device?.region].find(
            (value): value is string =>
              typeof value === "string" && AWS_REGION_PATTERN.test(value),
          );

          return {
            accessToken,
            refreshToken,
            expiresAt,
            profileArn,
            authMethod,
            region: storedRegion ?? KIRO_DEFAULT_REGION,
            clientId,
            clientSecret,
          };
        } catch {}
      } finally {
        db.close();
      }
    } catch {}
  }

  return undefined;
}

export async function importExistingKiroAuth(): Promise<KiroCredential | undefined> {
  const stored = await readKiroStoredAuth();
  if (!stored) return undefined;

  if (stored.refreshToken && kiroCredentialNeedsRefresh(stored)) {
    try {
      return await refreshKiroToken(stored.refreshToken, stored);
    } catch {
      return stored;
    }
  }

  return stored;
}

export const KIRO_REFRESH_SKEW_MS = 5 * 60 * 1000;

export function kiroCredentialNeedsRefresh(
  credential: KiroCredential,
  now = Date.now(),
): boolean {
  return (
    credential.expiresAt !== undefined &&
    Number.isFinite(credential.expiresAt) &&
    credential.expiresAt - now < KIRO_REFRESH_SKEW_MS
  );
}

const inflightKiroRefreshes = new Map<string, Promise<string | undefined>>();

export function maybeRefreshKiroCredential(
  key: string,
  storedRefreshToken?: string,
): Promise<string | undefined> {
  const decoded = decodeKiroKey(key);
  const refreshToken = decoded?.refreshToken || storedRefreshToken;
  if (!refreshToken) return Promise.resolve(undefined);
  const inflight = inflightKiroRefreshes.get(refreshToken);
  if (inflight) return inflight;
  const pending = refreshKiroKey(refreshToken, decoded).finally(() => {
    inflightKiroRefreshes.delete(refreshToken);
  });
  inflightKiroRefreshes.set(refreshToken, pending);
  return pending;
}

async function refreshKiroKey(
  refreshToken: string,
  decoded: KiroCredential | undefined,
): Promise<string | undefined> {
  try {
    const refreshed = await refreshKiroToken(refreshToken, decoded);
    return encodeKiroKey(refreshed);
  } catch (error) {
    if (error instanceof KiroRefreshError && error.reauthRequired) throw error;
    return undefined;
  }
}

export interface KiroPromptCachingInfo {
  readonly supportsPromptCaching: boolean;
  readonly maximumCacheCheckpointsPerRequest?: number | undefined;
  readonly minimumTokensPerCacheCheckpoint?: number | undefined;
}

export interface KiroModelInfo {
  readonly modelId: string;
  readonly modelName?: string | undefined;
  readonly description?: string | undefined;
  readonly rateMultiplier?: number | undefined;
  readonly maxInputTokens?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly supportsImages?: boolean | undefined;
  readonly promptCaching?: KiroPromptCachingInfo | undefined;
  readonly additionalModelRequestFieldsSchema?: Readonly<Record<string, unknown>> | undefined;
  readonly defaultEffortLevel?: string | undefined;
  readonly thinkingToggleable?: boolean | undefined;
  readonly defaultThinkingEnabled?: boolean | undefined;
  readonly refusalFallbackModels?: readonly string[] | undefined;
}

export interface KiroUsageBonus {
  readonly bonusType?: string | undefined;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly status?: string | undefined;
  readonly currentUsage: number;
  readonly usageLimit: number;
  readonly expiresAt?: number | undefined;
  readonly redeemedAt?: number | undefined;
}

export interface KiroFreeTrialInfo {
  readonly status?: string | undefined;
  readonly currentUsage: number;
  readonly usageLimit: number;
  readonly expiresAt?: number | undefined;
}

export interface KiroAddOnInfo {
  readonly currentUsage: number;
  readonly usageLimit: number;
  readonly expiresAt?: number | undefined;
  readonly source?: string | undefined;
}

export interface KiroUsageBreakdown {
  readonly resourceType?: string | undefined;
  readonly displayName?: string | undefined;
  readonly displayNamePlural?: string | undefined;
  readonly unit?: string | undefined;
  readonly currency?: string | undefined;
  readonly currentUsage: number;
  readonly usageLimit: number;
  readonly currentOverages: number;
  readonly overageCap?: number | undefined;
  readonly overageRate?: number | undefined;
  readonly nextDateReset?: number | undefined;
  readonly bonuses?: readonly KiroUsageBonus[] | undefined;
  readonly freeTrialInfo?: KiroFreeTrialInfo | undefined;
  readonly addOns?: readonly KiroAddOnInfo[] | undefined;
  readonly addOnTotalUsage?: number | undefined;
  readonly addOnTotalLimit?: number | undefined;
}

export interface KiroUsageLimits {
  readonly subscriptionTitle?: string | undefined;
  readonly subscriptionType?: string | undefined;
  readonly overageStatus?: string | undefined;
  readonly nextDateReset?: number | undefined;
  readonly daysUntilReset?: number | undefined;
  readonly breakdowns: readonly KiroUsageBreakdown[];
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseKiroBonuses(value: unknown): KiroUsageBonus[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const bonuses: KiroUsageBonus[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (!rec) continue;
    const used =
      optionalNumber(rec.currentUsageWithPrecision) ??
      optionalNumber(rec.currentUsage);
    const limit =
      optionalNumber(rec.usageLimitWithPrecision) ??
      optionalNumber(rec.usageLimit);
    if (used === undefined || limit === undefined) continue;
    bonuses.push({
      bonusType: typeof rec.bonusType === "string" ? rec.bonusType : undefined,
      displayName: typeof rec.displayName === "string" ? rec.displayName : undefined,
      description: typeof rec.description === "string" ? rec.description : undefined,
      status: typeof rec.status === "string" ? rec.status : undefined,
      currentUsage: used,
      usageLimit: limit,
      expiresAt: optionalNumber(rec.expiresAt),
      redeemedAt: optionalNumber(rec.redeemedAt),
    });
  }
  return bonuses.length > 0 ? bonuses : undefined;
}

function parseKiroFreeTrial(value: unknown): KiroFreeTrialInfo | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const used =
    optionalNumber(rec.currentUsageWithPrecision) ??
    optionalNumber(rec.currentUsage);
  const limit =
    optionalNumber(rec.usageLimitWithPrecision) ??
    optionalNumber(rec.usageLimit);
  if (used === undefined || limit === undefined) return undefined;
  return {
    status: typeof rec.freeTrialStatus === "string" ? rec.freeTrialStatus : undefined,
    currentUsage: used,
    usageLimit: limit,
    expiresAt: optionalNumber(rec.freeTrialExpiry),
  };
}

function parseKiroAddOnMetadata(value: unknown): Pick<
  KiroUsageBreakdown,
  "addOns" | "addOnTotalUsage" | "addOnTotalLimit"
> {
  const rec = asRecord(value);
  if (!rec) return {};
  const addOns: KiroAddOnInfo[] = [];
  if (Array.isArray(rec.addOns)) {
    for (const item of rec.addOns) {
      const entry = asRecord(item);
      if (!entry) continue;
      const used =
        optionalNumber(entry.currentUsageWithPrecision) ??
        optionalNumber(entry.currentUsage);
      const limit =
        optionalNumber(entry.usageLimitWithPrecision) ??
        optionalNumber(entry.usageLimit);
      if (used === undefined || limit === undefined) continue;
      addOns.push({
        currentUsage: used,
        usageLimit: limit,
        expiresAt: optionalNumber(entry.expiresAt),
        source: typeof entry.source === "string" ? entry.source : undefined,
      });
    }
  }
  const addOnTotalUsage = optionalNumber(rec.addOnTotalUsage);
  const addOnTotalLimit = optionalNumber(rec.addOnTotalLimit);
  return {
    ...(addOns.length > 0 ? { addOns } : {}),
    ...(addOnTotalUsage !== undefined ? { addOnTotalUsage } : {}),
    ...(addOnTotalLimit !== undefined ? { addOnTotalLimit } : {}),
  };
}

function parseModelSchemaHints(schema: Record<string, unknown> | undefined): Pick<
  KiroModelInfo,
  "defaultEffortLevel" | "thinkingToggleable" | "defaultThinkingEnabled"
> {
  const properties = asRecord(schema?.properties);
  const outputEffort = asRecord(asRecord(asRecord(properties?.output_config)?.properties)?.effort);
  const reasoningEffort = asRecord(asRecord(asRecord(properties?.reasoning)?.properties)?.effort);
  const defaultEffortLevel =
    typeof outputEffort?.default === "string"
      ? outputEffort.default
      : typeof reasoningEffort?.default === "string"
        ? reasoningEffort.default
        : undefined;
  const thinkingType = asRecord(asRecord(asRecord(properties?.thinking)?.properties)?.type);
  const thinkingEnum = Array.isArray(thinkingType?.enum)
    ? thinkingType.enum.filter((entry): entry is string => typeof entry === "string")
    : [];
  const toggleable = thinkingEnum.includes("adaptive") && thinkingEnum.includes("disabled");
  const defaultThinkingEnabled = toggleable && typeof thinkingType?.default === "string"
    ? thinkingType.default !== "disabled"
    : undefined;
  return {
    ...(defaultEffortLevel ? { defaultEffortLevel } : {}),
    ...(toggleable ? { thinkingToggleable: true } : {}),
    ...(defaultThinkingEnabled !== undefined ? { defaultThinkingEnabled } : {}),
  };
}

function parseRefusalFallbacks(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = value
    .map((entry) => asRecord(entry)?.modelId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  return ids.length > 0 ? ids : undefined;
}

function parseModelInfo(value: unknown): KiroModelInfo | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const modelId =
    typeof rec.modelId === "string"
      ? rec.modelId
      : typeof rec.id === "string"
        ? rec.id
        : "";
  if (!modelId) return undefined;
  const tokenLimits = asRecord(rec.tokenLimits);
  const inputTypes = Array.isArray(rec.supportedInputTypes)
    ? rec.supportedInputTypes
    : undefined;
  const promptCaching = asRecord(rec.promptCaching);
  const requestFieldsSchema = asRecord(rec.additionalModelRequestFieldsSchema);
  const refusalFallbackModels = parseRefusalFallbacks(rec.refusalFallbackModels);
  return {
    modelId,
    modelName:
      typeof rec.modelName === "string" ? rec.modelName : undefined,
    description:
      typeof rec.description === "string" ? rec.description : undefined,
    rateMultiplier: optionalNumber(rec.rateMultiplier),
    maxInputTokens: tokenLimits ? optionalNumber(tokenLimits.maxInputTokens) : undefined,
    maxOutputTokens: tokenLimits ? optionalNumber(tokenLimits.maxOutputTokens) : undefined,
    supportsImages: inputTypes
      ? inputTypes.some((t) => typeof t === "string" && t.toUpperCase() === "IMAGE")
      : undefined,
    promptCaching: promptCaching && typeof promptCaching.supportsPromptCaching === "boolean"
      ? {
          supportsPromptCaching: promptCaching.supportsPromptCaching,
          maximumCacheCheckpointsPerRequest: optionalNumber(
            promptCaching.maximumCacheCheckpointsPerRequest,
          ),
          minimumTokensPerCacheCheckpoint: optionalNumber(
            promptCaching.minimumTokensPerCacheCheckpoint,
          ),
        }
      : undefined,
    additionalModelRequestFieldsSchema: requestFieldsSchema ?? undefined,
    ...parseModelSchemaHints(requestFieldsSchema),
    ...(refusalFallbackModels ? { refusalFallbackModels } : {}),
  };
}

function kiroCatalogHeaders(credential: KiroCredential): Record<string, string> {
  const userAgent = kiroCliUserAgent();
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Accept-Encoding": "identity",
    "Amz-Sdk-Request": "attempt=1; max=3",
    "Amz-Sdk-Invocation-Id": randomUUID(),
    "User-Agent": userAgent,
    "X-Amz-User-Agent": userAgent,
    "x-amzn-kiro-origin": KIRO_CLI_ORIGIN,
    "x-amzn-codewhisperer-optout": "true",
  };
  if (credential.authMethod === "api_key" && credential.apiKey) {
    headers["Authorization"] = `Bearer ${credential.apiKey}`;
    headers["TokenType"] = "API_KEY";
  } else if (credential.accessToken) {
    headers["Authorization"] = `Bearer ${credential.accessToken}`;
    if (credential.authMethod === "external_idp") {
      headers["TokenType"] = "EXTERNAL_IDP";
    }
  }
  return headers;
}

export type KiroApiGeneration = "modern" | "legacy";

export interface KiroModelCatalogResult {
  readonly models: readonly KiroModelInfo[];
  readonly generation: KiroApiGeneration;
  readonly complete: boolean;
  readonly defaultModel?: string | undefined;
}

const KIRO_LIST_MODELS_MAX_PAGES = 10;

function catalogPageSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function buildKiroCatalogRequest(
  generation: KiroApiGeneration,
  legacyRegion: string,
  apiRegion: string,
  credential: KiroCredential,
  baseHeaders: Record<string, string>,
  nextToken?: string,
): { url: string; init: RequestInit } {
  if (generation === "modern") {
    return {
      url: `https://management.${apiRegion}.kiro.dev/`,
      init: {
        method: "POST",
        headers: kiroControlPlaneHeaders(
          "ListAvailableModels",
          kiroCredentialBearer(credential),
          3,
        ),
        body: JSON.stringify({
          origin: KIRO_CLI_ORIGIN,
          ...(credential.profileArn ? { profileArn: credential.profileArn } : {}),
          ...(nextToken ? { nextToken } : {}),
        }),
      },
    };
  }
  const params = new URLSearchParams({ origin: "AI_EDITOR" });
  if (credential.profileArn) params.set("profileArn", credential.profileArn);
  if (nextToken) params.set("nextToken", nextToken);
  return {
    url: `https://q.${legacyRegion}.amazonaws.com/ListAvailableModels?${params.toString()}`,
    init: { method: "GET", headers: baseHeaders },
  };
}

export async function discoverKiroModelsDetailed(
  credential: KiroCredential,
  signal?: AbortSignal | undefined,
): Promise<KiroModelCatalogResult> {
  signal?.throwIfAborted();
  const legacyRegion = assertValidAwsRegion(credential.region);
  const apiRegion = resolveKiroRuntimeRegion(credential);
  const baseHeaders = kiroCatalogHeaders(credential);
  const generations: readonly KiroApiGeneration[] = ["modern", "legacy"];
  let lastStatus: number | undefined;
  let lastError: unknown;
  for (const generation of generations) {
    const models: KiroModelInfo[] = [];
    const seenTokens = new Set<string>();
    let nextToken: string | undefined;
    let defaultModel: string | undefined;
    let succeeded = false;
    let complete = false;
    for (let page = 0; page < KIRO_LIST_MODELS_MAX_PAGES; page += 1) {
      signal?.throwIfAborted();
      const request = buildKiroCatalogRequest(
        generation,
        legacyRegion,
        apiRegion,
        credential,
        baseHeaders,
        nextToken,
      );
      try {
        const response = await fetch(request.url, {
          ...request.init,
          signal: catalogPageSignal(signal),
        });
        if (!response.ok) {
          if (page === 0) lastStatus = response.status;
          break;
        }
        const json = asRecord(await response.json().catch(() => ({})));
        const pageDefault = asRecord(json?.defaultModel)?.modelId;
        if (!defaultModel && typeof pageDefault === "string" && pageDefault) {
          defaultModel = pageDefault;
        }
        const pageModels = Array.isArray(json?.models) ? json.models : [];
        models.push(
          ...pageModels
            .map(parseModelInfo)
            .filter((info): info is KiroModelInfo => info !== undefined),
        );
        succeeded = true;
        const token = typeof json?.nextToken === "string" && json.nextToken
          ? json.nextToken
          : undefined;
        if (!token || seenTokens.has(token)) {
          complete = !token;
          break;
        }
        seenTokens.add(token);
        nextToken = token;
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        if (page === 0) lastError = error;
        break;
      }
    }
    if (succeeded) {
      return {
        models,
        generation,
        complete,
        ...(defaultModel ? { defaultModel } : {}),
      };
    }
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
  throw new Error(
    `ListAvailableModels failed${lastStatus ? ` (HTTP ${lastStatus})` : ""}${detail}`,
  );
}

export async function listKiroModelsDetailed(
  credential: KiroCredential,
): Promise<readonly KiroModelInfo[]> {
  return (await discoverKiroModelsDetailed(credential)).models;
}

interface KiroSignedRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
}

interface KiroUsageRequest extends KiroSignedRequest {
  readonly body: Record<string, unknown>;
}

function kiroUsageRequests(credential: KiroCredential): KiroUsageRequest[] {
  const region = assertValidAwsRegion(credential.region);
  const apiRegion = resolveKiroRuntimeRegion(credential);
  const bearer = kiroCredentialBearer(credential);
  const profile = credential.profileArn ? { profileArn: credential.profileArn } : {};
  const legacyHeaders = kiroAwsJsonHeaders(
    "AmazonCodeWhispererService.GetUsageLimits",
    bearer.accessToken,
    bearer.tokenType,
  );
  const legacy = (url: string, origin: string): KiroUsageRequest => ({
    url,
    headers: legacyHeaders,
    body: { origin, resourceType: "AGENTIC_REQUEST", isEmailRequired: false, ...profile },
  });
  return [
    {
      url: `https://management.${apiRegion}.kiro.dev/`,
      headers: kiroControlPlaneHeaders("GetUsageLimits", bearer, 1),
      body: { origin: KIRO_CLI_ORIGIN, ...profile },
    },
    legacy(`https://q.${region}.amazonaws.com/`, "AI_EDITOR"),
    legacy(`https://codewhisperer.${region}.amazonaws.com/`, "AI_EDITOR"),
    legacy(`https://runtime.${apiRegion}.kiro.dev/`, KIRO_CLI_ORIGIN),
  ];
}

function kiroPreciseNumber(
  record: Record<string, unknown>,
  field: string,
): number | undefined {
  return optionalNumber(record[`${field}WithPrecision`]) ?? optionalNumber(record[field]);
}

function parseKiroUsageBreakdown(entry: unknown): KiroUsageBreakdown[] {
  const rec = asRecord(entry);
  if (!rec) return [];
  const used = kiroPreciseNumber(rec, "currentUsage");
  const limit = kiroPreciseNumber(rec, "usageLimit");
  if (used === undefined || limit === undefined) return [];
  const bonuses = parseKiroBonuses(rec.bonuses);
  const freeTrialInfo = parseKiroFreeTrial(rec.freeTrialInfo);
  return [{
    resourceType: optionalString(rec.resourceType),
    displayName: optionalString(rec.displayName),
    displayNamePlural: optionalString(rec.displayNamePlural),
    unit: optionalString(rec.unit),
    currency: optionalString(rec.currency),
    currentUsage: used,
    usageLimit: limit,
    currentOverages: kiroPreciseNumber(rec, "currentOverages") ?? 0,
    overageCap: kiroPreciseNumber(rec, "overageCap"),
    overageRate: optionalNumber(rec.overageRate),
    nextDateReset: optionalNumber(rec.nextDateReset),
    ...(bonuses ? { bonuses } : {}),
    ...(freeTrialInfo ? { freeTrialInfo } : {}),
    ...parseKiroAddOnMetadata(rec.addOnMetadata),
  }];
}

function parseKiroUsage(json: Record<string, unknown>): KiroUsageLimits {
  const subscription = asRecord(json.subscriptionInfo);
  const overage = asRecord(json.overageConfiguration);
  const list = Array.isArray(json.usageBreakdownList) ? json.usageBreakdownList : [];
  return {
    subscriptionTitle: optionalString(subscription?.subscriptionTitle),
    subscriptionType: optionalString(subscription?.type),
    overageStatus: optionalString(overage?.overageStatus),
    nextDateReset: optionalNumber(json.nextDateReset),
    daysUntilReset: optionalNumber(json.daysUntilReset),
    breakdowns: list.flatMap(parseKiroUsageBreakdown),
  };
}

async function fetchKiroUsage(request: KiroUsageRequest): Promise<KiroUsageLimits> {
  const response = await fetch(request.url, {
    method: "POST",
    headers: request.headers,
    body: JSON.stringify(request.body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const detail = text ? `: ${text.slice(0, 200)}` : "";
    throw new Error(`GetUsageLimits failed (HTTP ${response.status})${detail}`);
  }
  const json = asRecord(await response.json().catch(() => ({})));
  if (!json) throw new Error("GetUsageLimits returned an invalid payload");
  return parseKiroUsage(json);
}

export async function getKiroUsageLimits(
  credential: KiroCredential,
): Promise<KiroUsageLimits> {
  let lastError: Error | undefined;
  for (const request of kiroUsageRequests(credential)) {
    try {
      return await fetchKiroUsage(request);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError ?? new Error("GetUsageLimits failed on all Kiro endpoints");
}
