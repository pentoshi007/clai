import { replaceProviderKey } from "../../store/keys.js";
import { ProviderError } from "../http.js";
import type { ProviderAuth } from "../provider.js";
import { findSupergrokAccount, storedSupergrokAccounts, withSupergrokAccountLock } from "./supergrok-accounts.js";
import { readGrokCliCredential } from "./supergrok-cli-import.js";
import {
  encodeSupergrokCredential,
  parseSupergrokCredential,
  SUPERGROK_SIGN_IN_HINT,
  supergrokCredentialMetadata,
  type SupergrokCredential,
} from "./supergrok-credential.js";
import { refreshSupergrokTokens } from "./supergrok-oauth.js";
import { currentSupergrokClientVersion, upgradeSupergrokClientVersion } from "./supergrok-transport.js";

const REFRESH_BUFFER_MS = 2 * 60_000;
const MAX_REMEMBERED_ROTATIONS = 64;

interface SupergrokSession {
  readonly value: string;
  readonly credential: SupergrokCredential;
}

const rotations = new Map<string, SupergrokSession>();

function rememberRotation(previous: string, session: SupergrokSession): void {
  for (const [value, target] of rotations) {
    if (target.value === previous) rotations.set(value, session);
  }
  rotations.delete(session.value);
  rotations.set(previous, session);
  while (rotations.size > MAX_REMEMBERED_ROTATIONS) rotations.delete(rotations.keys().next().value!);
}

function sessionFor(rawValue = ""): SupergrokSession {
  const value = rawValue.trim();
  const credential = parseSupergrokCredential(value);
  return rotations.get(value) ?? { value, credential };
}

function expiresWithin({ expiresAt }: SupergrokCredential, milliseconds: number): boolean {
  return expiresAt !== undefined && expiresAt <= Date.now() + milliseconds;
}

async function newerStoredSession(session: SupergrokSession): Promise<SupergrokSession | undefined> {
  const slot = await findSupergrokAccount(session.credential.accountId);
  if (!slot || slot.value === session.value) return undefined;
  const stored = { value: slot.value, credential: parseSupergrokCredential(slot.value) };
  return expiresWithin(stored.credential, 0) || stored.credential.accessToken === session.credential.accessToken ? undefined : stored;
}

async function newerGrokCliCredential({ accountId, accessToken }: SupergrokCredential): Promise<SupergrokCredential | undefined> {
  const credential = await readGrokCliCredential();
  if (!credential || !accountId || credential.accountId !== accountId) return undefined;
  return credential.accessToken === accessToken || expiresWithin(credential, 0) ? undefined : credential;
}

async function rotateCredential(credential: SupergrokCredential): Promise<SupergrokCredential> {
  try {
    return await refreshSupergrokTokens(credential);
  } catch (error) {
    const shared = error instanceof ProviderError && error.status === 401 ? await newerGrokCliCredential(credential) : undefined;
    if (shared) return shared;
    throw error;
  }
}

async function persistRotation(previous: string, { value, credential }: SupergrokSession): Promise<void> {
  try {
    await replaceProviderKey("supergrok", previous, value, supergrokCredentialMetadata(credential));
  } catch {
    throw new ProviderError(`Grok refreshed this session, but clai could not save it. ${SUPERGROK_SIGN_IN_HINT}`);
  }
}

async function renewSession(stale: SupergrokSession): Promise<SupergrokSession> {
  return withSupergrokAccountLock(async () => {
    const current = rotations.get(stale.value) ?? stale;
    const stored = await newerStoredSession(current);
    if (stored) {
      rememberRotation(stale.value, stored);
      return stored;
    }
    if (current.value !== stale.value) return current;
    const value = encodeSupergrokCredential(await rotateCredential(current.credential));
    const renewed = { value, credential: parseSupergrokCredential(value) };
    rememberRotation(current.value, renewed);
    await persistRotation(current.value, renewed);
    return renewed;
  });
}

function applySession(auth: ProviderAuth, { value, credential }: SupergrokSession): void {
  auth.apiKey = value;
  auth.refreshToken = credential.refreshToken;
  auth.expiresAt = credential.expiresAt;
}

async function activeSession(auth: ProviderAuth): Promise<SupergrokSession> {
  const session = sessionFor(auth.apiKey);
  if (!expiresWithin(session.credential, REFRESH_BUFFER_MS)) return session;
  try {
    return await renewSession(session);
  } catch (error) {
    if (expiresWithin(session.credential, 0)) throw error;
    return session;
  }
}

async function withCompatibleClient<T>(run: () => Promise<T>): Promise<T> {
  const version = currentSupergrokClientVersion();
  try {
    return await run();
  } catch (error) {
    const outdated = error instanceof ProviderError && error.status === 426;
    if (!outdated || !(await upgradeSupergrokClientVersion(version))) throw error;
    return run();
  }
}

export async function withSupergrokCredential<T>(
  auth: ProviderAuth,
  run: (credential: SupergrokCredential) => Promise<T>,
  canRetry: () => boolean = () => true,
): Promise<T> {
  let session = await activeSession(auth);
  applySession(auth, session);
  try {
    return await withCompatibleClient(() => run(session.credential));
  } catch (error) {
    const rejected = error instanceof ProviderError && error.status === 401;
    if (!rejected || !session.credential.refreshToken || !canRetry()) throw error;
    session = await renewSession(session);
    applySession(auth, session);
    return withCompatibleClient(() => run(session.credential));
  }
}

export async function refreshSupergrokAccount(slotId: string): Promise<SupergrokCredential> {
  const { keys } = await storedSupergrokAccounts();
  const slot = keys.find(({ id }) => id === slotId);
  if (!slot) throw new Error("Grok subscription account was not found.");
  return (await renewSession(sessionFor(slot.value))).credential;
}
