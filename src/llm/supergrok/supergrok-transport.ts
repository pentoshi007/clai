import { gt, valid } from "semver";
import { asRecord } from "../catalog-facts.js";

export const SUPERGROK_BASE_URL = "https://cli-chat-proxy.grok.com/v1";

const COMPATIBLE_CLIENT_VERSION = "1.0.116";
const CLIENT_RELEASE_URL = "https://registry.npmjs.org/@xai-official/grok/latest";
const CLIENT_RELEASE_TIMEOUT_MS = 5_000;

let clientVersion = COMPATIBLE_CLIENT_VERSION;
let pendingUpgrade: Promise<boolean> | undefined;

export function currentSupergrokClientVersion(): string {
  return clientVersion;
}

export function supergrokClientHeaders(conversationId?: string): Record<string, string> {
  return {
    "x-xai-token-auth": "xai-grok-cli",
    "x-grok-client-identifier": "grok-shell",
    "x-grok-client-mode": "headless",
    "x-grok-client-version": clientVersion,
    ...(conversationId ? { "x-grok-conv-id": conversationId, "x-grok-session-id": conversationId } : {}),
  };
}

export function supergrokRequestHeaders(accessToken: string): Record<string, string> {
  return { accept: "application/json", authorization: `Bearer ${accessToken}`, ...supergrokClientHeaders() };
}

async function adoptLatestClientVersion(rejected: string): Promise<boolean> {
  try {
    const response = await fetch(CLIENT_RELEASE_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(CLIENT_RELEASE_TIMEOUT_MS),
    });
    const version = response.ok ? asRecord(await response.json())?.version : undefined;
    if (typeof version !== "string" || !valid(version) || !gt(version, rejected)) return false;
    clientVersion = version;
    return true;
  } catch {
    return false;
  }
}

export async function upgradeSupergrokClientVersion(rejected: string): Promise<boolean> {
  if (clientVersion !== rejected) return true;
  pendingUpgrade ??= adoptLatestClientVersion(rejected).finally(() => {
    pendingUpgrade = undefined;
  });
  return pendingUpgrade;
}

export function resetSupergrokClientVersionForTesting(): void {
  clientVersion = COMPATIBLE_CLIENT_VERSION;
  pendingUpgrade = undefined;
}
