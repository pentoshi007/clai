import { appendProviderKey, getProviderKeys, replaceProviderKey } from "../../store/keys.js";
import { ProviderError } from "../http.js";
import type { ProviderAuth } from "../provider.js";
import { ANTIGRAVITY_DISPLAY_NAME } from "../provider-identity.js";
import { AntigravityEligibilityError } from "./antigravity-eligibility.js";
import {
  ANTIGRAVITY_DEFAULT_AUTH_METHOD,
  AntigravityAuthError,
  type AntigravityCliToken,
  type AntigravityCredential,
  readAntigravityCliToken,
  refreshAntigravityToken,
} from "./antigravity-oauth.js";

export const ANTIGRAVITY_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const ANTIGRAVITY_REFRESH_GRACE_MS = 30 * 1000;

export function antigravityCredentialMetadata(credential: {
  readonly refreshToken?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly authMethod?: string | undefined;
}): { refreshToken?: string; expiresAt?: number; authMethod?: string } {
  const authMethod = credential.authMethod?.trim();
  return {
    ...(credential.refreshToken ? { refreshToken: credential.refreshToken } : {}),
    ...(credential.expiresAt !== undefined ? { expiresAt: credential.expiresAt } : {}),
    ...(authMethod ? { authMethod } : {}),
  };
}

export async function storeAntigravityCredential(credential: {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly authMethod?: string | undefined;
}): Promise<"keychain" | "fallback"> {
  const metadata = antigravityCredentialMetadata(credential);
  if (credential.refreshToken) {
    const multi = await getProviderKeys("antigravity");
    const existing = multi.source === "env"
      ? undefined
      : multi.keys.find((slot) => slot.refreshToken === credential.refreshToken);
    if (existing) {
      const replaced = await replaceProviderKey(
        "antigravity",
        existing.value,
        credential.accessToken,
        metadata,
      );
      if (replaced) return multi.source === "keychain" ? "keychain" : "fallback";
    }
  }
  return appendProviderKey("antigravity", credential.accessToken, metadata);
}

class AntigravityCredentialStoreError extends Error {}

interface RefreshedAntigravityCredential {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly authMethod: string;
}

const slotMetadataCache = new Map<
  string,
  {
    readonly refreshToken?: string | undefined;
    readonly expiresAt?: number | undefined;
    readonly authMethod?: string | undefined;
  }
>();

async function lookupAntigravitySlotMetadata(accessToken: string): Promise<{
  refreshToken?: string | undefined;
  expiresAt?: number | undefined;
  authMethod?: string | undefined;
}> {
  const cached = slotMetadataCache.get(accessToken);
  if (cached) return cached;
  const multi = await getProviderKeys("antigravity").catch(() => undefined);
  const slot = multi && multi.source !== "env"
    ? multi.keys.find((candidate) => candidate.value === accessToken)
    : undefined;
  const metadata = {
    ...(slot?.refreshToken ? { refreshToken: slot.refreshToken } : {}),
    ...(slot?.expiresAt !== undefined ? { expiresAt: slot.expiresAt } : {}),
    ...(slot?.authMethod ? { authMethod: slot.authMethod } : {}),
  };
  const hasMetadata =
    metadata.refreshToken !== undefined ||
    metadata.expiresAt !== undefined ||
    metadata.authMethod !== undefined;
  if (hasMetadata) {
    slotMetadataCache.set(accessToken, metadata);
    while (slotMetadataCache.size > 32) {
      slotMetadataCache.delete(slotMetadataCache.keys().next().value!);
    }
  }
  return metadata;
}

export async function resolveAntigravityCredential(
  auth: ProviderAuth,
): Promise<AntigravityCredential> {
  const accessToken = typeof auth.apiKey === "string" ? auth.apiKey.trim() : "";
  if (!accessToken) {
    throw new AntigravityAuthError(
      `${ANTIGRAVITY_DISPLAY_NAME} authentication required. Run \`clai auth antigravity\` to sign in.`,
    );
  }
  const slot = await lookupAntigravitySlotMetadata(accessToken);
  const refreshToken = auth.refreshToken ?? slot.refreshToken;
  const expiresAt = auth.expiresAt ?? slot.expiresAt;
  const authMethod =
    auth.authMethod?.trim() || slot.authMethod || ANTIGRAVITY_DEFAULT_AUTH_METHOD;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    authMethod,
  };
}

export function isAntigravityAuthFailure(error: unknown): boolean {
  if (error instanceof AntigravityEligibilityError) return false;
  if (error instanceof ProviderError) {
    return (
      error.status === 401 ||
      (error.status === 403 &&
        /expired|invalid|unauthorized|not allowed|denied|insufficient|scope/i.test(error.message))
    );
  }
  return (
    error instanceof AntigravityAuthError &&
    (error.status === 401 || error.status === 403)
  );
}

const refreshesInFlight = new Map<string, Promise<RefreshedAntigravityCredential>>();

async function persistAntigravityCredential(
  oldToken: string,
  fresh: RefreshedAntigravityCredential,
): Promise<void> {
  try {
    const replaced = await replaceProviderKey("antigravity", oldToken, fresh.accessToken, {
      refreshToken: fresh.refreshToken,
      expiresAt: fresh.expiresAt,
      ...(fresh.authMethod ? { authMethod: fresh.authMethod } : {}),
    });
    if (replaced) return;
    const multi = await getProviderKeys("antigravity");
    if (multi.source === "env" || multi.keys.some((key) => key.value === fresh.accessToken)) {
      return;
    }
  } catch {
    throw new AntigravityCredentialStoreError(
      `${ANTIGRAVITY_DISPLAY_NAME} refreshed its credentials, but clai could not save the rotated tokens. Sign in again with \`clai auth antigravity\`.`,
    );
  }
  throw new AntigravityCredentialStoreError(
    `${ANTIGRAVITY_DISPLAY_NAME} refreshed its credentials, but the matching clai account could not be found to save them.`,
  );
}

async function refreshAndPersistAntigravityCredential(
  oldToken: string,
  refreshToken: string,
  auth: ProviderAuth,
  authMethod: string,
): Promise<RefreshedAntigravityCredential> {
  const pending = refreshesInFlight.get(refreshToken);
  if (pending) {
    const fresh = await pending;
    auth.apiKey = fresh.accessToken;
    auth.refreshToken = fresh.refreshToken;
    auth.expiresAt = fresh.expiresAt;
    return fresh;
  }
  const task = (async () => {
    const tokens = await refreshAntigravityToken(refreshToken);
    const fresh: RefreshedAntigravityCredential = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? refreshToken,
      expiresAt: tokens.expiresAt ?? Date.now() + 3_600_000,
      authMethod: authMethod.trim() || ANTIGRAVITY_DEFAULT_AUTH_METHOD,
    };
    await persistAntigravityCredential(oldToken, fresh);
    return fresh;
  })();
  refreshesInFlight.set(refreshToken, task);
  try {
    const fresh = await task;
    auth.apiKey = fresh.accessToken;
    auth.refreshToken = fresh.refreshToken;
    auth.expiresAt = fresh.expiresAt;
    return fresh;
  } finally {
    if (refreshesInFlight.get(refreshToken) === task) refreshesInFlight.delete(refreshToken);
  }
}

function applyRefreshedCredential(
  credential: AntigravityCredential,
  fresh: RefreshedAntigravityCredential,
): AntigravityCredential {
  return {
    ...credential,
    accessToken: fresh.accessToken,
    refreshToken: fresh.refreshToken,
    expiresAt: fresh.expiresAt,
  };
}

export async function withAntigravityCredential<T>(
  auth: ProviderAuth,
  run: (credential: AntigravityCredential) => Promise<T>,
  onStatus?: ((message: string) => void) | undefined,
  canRetry: () => boolean = () => true,
): Promise<T> {
  let credential = await resolveAntigravityCredential(auth);
  const expiringSoon =
    credential.refreshToken !== undefined &&
    credential.expiresAt !== undefined &&
    credential.expiresAt <= Date.now() + ANTIGRAVITY_REFRESH_BUFFER_MS;
  if (expiringSoon) {
    onStatus?.("ℹ Antigravity token expiring — refreshing");
    try {
      const fresh = await refreshAndPersistAntigravityCredential(
        credential.accessToken,
        credential.refreshToken!,
        auth,
        credential.authMethod,
      );
      credential = applyRefreshedCredential(credential, fresh);
      onStatus?.("ℹ Antigravity token refreshed");
    } catch (error) {
      if (error instanceof AntigravityCredentialStoreError) throw error;
      if (error instanceof AntigravityAuthError && error.status && [400, 401, 403].includes(error.status)) {
        throw error;
      }
      if (credential.expiresAt !== undefined && credential.expiresAt <= Date.now() + ANTIGRAVITY_REFRESH_GRACE_MS) {
        throw error;
      }
      onStatus?.("ℹ Antigravity refresh temporarily failed; using the current token until it expires");
    }
  } else if (
    !credential.refreshToken &&
    credential.expiresAt !== undefined &&
    credential.expiresAt <= Date.now()
  ) {
    throw new ProviderError(
      `${ANTIGRAVITY_DISPLAY_NAME} access token expired and no refresh token is available. Run \`clai auth antigravity\` to sign in again.`,
      401,
    );
  }
  try {
    return await run(credential);
  } catch (error) {
    if (!isAntigravityAuthFailure(error) || !credential.refreshToken || !canRetry()) {
      throw error;
    }
    onStatus?.("ℹ Antigravity authentication rejected — refreshing token");
    const fresh = await refreshAndPersistAntigravityCredential(
      credential.accessToken,
      credential.refreshToken,
      auth,
      credential.authMethod,
    );
    credential = applyRefreshedCredential(credential, fresh);
    onStatus?.("ℹ Antigravity token refreshed — retrying request");
    return run(credential);
  }
}

export async function refreshAntigravityAccount(slotId: string): Promise<AntigravityCredential> {
  const multi = await getProviderKeys("antigravity");
  const slot = multi.source === "env"
    ? undefined
    : multi.keys.find((candidate) => candidate.id === slotId);
  if (!slot) throw new AntigravityAuthError("Antigravity account was not found.");
  if (!slot.refreshToken) {
    throw new AntigravityAuthError(
      "This Antigravity account has no refresh token. Sign in again with `clai auth antigravity`.",
    );
  }
  const auth: ProviderAuth = {
    apiKey: slot.value,
    refreshToken: slot.refreshToken,
    ...(slot.expiresAt !== undefined ? { expiresAt: slot.expiresAt } : {}),
    ...(slot.authMethod ? { authMethod: slot.authMethod } : {}),
  };
  const fresh = await refreshAndPersistAntigravityCredential(
    slot.value,
    slot.refreshToken,
    auth,
    slot.authMethod ?? ANTIGRAVITY_DEFAULT_AUTH_METHOD,
  );
  return {
    accessToken: fresh.accessToken,
    refreshToken: fresh.refreshToken,
    expiresAt: fresh.expiresAt,
    authMethod: fresh.authMethod,
  };
}

export async function importAntigravityCliCredential(): Promise<AntigravityCliToken> {
  return readAntigravityCliToken();
}

export async function importFreshAntigravityCliCredential(): Promise<AntigravityCliToken> {
  const imported = await importAntigravityCliCredential();
  if (
    imported.refreshToken &&
    imported.expiresAt !== undefined &&
    imported.expiresAt <= Date.now() + ANTIGRAVITY_REFRESH_BUFFER_MS
  ) {
    const refreshed = await refreshAntigravityToken(imported.refreshToken);
    return {
      ...imported,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? imported.refreshToken,
      expiresAt: refreshed.expiresAt ?? Date.now() + 3_600_000,
      ...(refreshed.email ? { email: refreshed.email } : {}),
    };
  }
  return imported;
}
