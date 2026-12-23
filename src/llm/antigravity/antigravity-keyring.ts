import { loadKeytar } from "../../store/keys/secret-store.js";

export const ANTIGRAVITY_KEYRING_SERVICE = "gemini";
export const ANTIGRAVITY_KEYRING_ACCOUNTS = [
  "antigravity-unified",
  "antigravity-oauth-token",
  "antigravity",
] as const;

const KEYRING_TIMEOUT_MS = 15_000;
const KEYRING_BASE64_PREFIX = "go-keyring-base64:";
const KEYRING_TIMEOUT = Symbol("antigravity-keyring-timeout");

export interface AntigravityKeyringBackend {
  getPassword(service: string, account: string): Promise<string | null>;
}

export function decodeAntigravityKeyringSecret(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith(KEYRING_BASE64_PREFIX)) return trimmed;
  return Buffer.from(
    trimmed.slice(KEYRING_BASE64_PREFIX.length),
    "base64",
  ).toString("utf8");
}

async function getPasswordWithTimeout(
  keyring: AntigravityKeyringBackend,
  account: string,
): Promise<string | null | typeof KEYRING_TIMEOUT> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      keyring.getPassword(ANTIGRAVITY_KEYRING_SERVICE, account),
      new Promise<typeof KEYRING_TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(KEYRING_TIMEOUT), KEYRING_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readAntigravityKeyringSecret(
  backend?: AntigravityKeyringBackend,
): Promise<string | undefined> {
  const keyring = backend ?? (await loadKeytar());
  if (!keyring) return undefined;
  for (const account of ANTIGRAVITY_KEYRING_ACCOUNTS) {
    try {
      const value = await getPasswordWithTimeout(keyring, account);
      if (value === KEYRING_TIMEOUT) return undefined;
      if (value) return value;
    } catch {}
  }
  return undefined;
}
