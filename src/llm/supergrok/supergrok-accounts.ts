import { withMcpStorageLock } from "../../mcp/storage-lock.js";
import {
  appendProviderKey,
  getProviderKeys,
  markProviderKeySuccess,
  MAX_PROVIDER_KEYS,
  replaceProviderKey,
  setProviderKeyDisabled,
  setProviderKeys,
  unsetProviderSecret,
  type ProviderKeySlot,
} from "../../store/keys.js";
import {
  decodeSupergrokCredential,
  encodeSupergrokCredential,
  parseSupergrokCredential,
  supergrokCredentialMetadata,
  type SupergrokCredential,
} from "./supergrok-credential.js";

const LOCK_WAIT_MS = 60_000;

export interface SupergrokAccountRow {
  readonly slotId?: string | undefined;
  readonly value: string;
  readonly disabled?: boolean | undefined;
}

export function withSupergrokAccountLock<T>(run: () => Promise<T>): Promise<T> {
  return withMcpStorageLock("supergrok-accounts", run, undefined, LOCK_WAIT_MS);
}

export async function storedSupergrokAccounts(): Promise<{ keys: ProviderKeySlot[]; activeIndex: number }> {
  const { keys, activeIndex, source } = await getProviderKeys("supergrok");
  return source === "env" ? { keys: [], activeIndex: 0 } : { keys, activeIndex };
}

export async function findSupergrokAccount(accountId: string | undefined): Promise<ProviderKeySlot | undefined> {
  if (!accountId) return undefined;
  const { keys } = await storedSupergrokAccounts();
  return keys.find((slot) => decodeSupergrokCredential(slot.value)?.accountId === accountId);
}

export async function storeSupergrokAccount(credential: SupergrokCredential, activate = false): Promise<void> {
  await withSupergrokAccountLock(async () => {
    const value = encodeSupergrokCredential(credential);
    const metadata = supergrokCredentialMetadata(credential);
    const existing = await findSupergrokAccount(credential.accountId);
    if (existing) await replaceProviderKey("supergrok", existing.value, value, metadata);
    else await appendProviderKey("supergrok", value, metadata);
    if (!activate) return;
    await setProviderKeyDisabled("supergrok", value, false);
    const { keys } = await storedSupergrokAccounts();
    const index = keys.findIndex((slot) => slot.value === value);
    if (index >= 0) await markProviderKeySuccess("supergrok", index);
  });
}

export async function saveSupergrokAccounts(rows: readonly SupergrokAccountRow[], activeIndex: number): Promise<number> {
  return withSupergrokAccountLock(async () => {
    const { keys } = await storedSupergrokAccounts();
    const stored = new Map(keys.map((slot) => [slot.id, slot.value]));
    const accounts = rows.flatMap((row, index) => {
      const value = row.slotId ? stored.get(row.slotId) : row.value.trim();
      if (!value) return [];
      parseSupergrokCredential(value);
      return [{ value, disabled: row.disabled === true, active: index === activeIndex }];
    });
    if (accounts.length > MAX_PROVIDER_KEYS) throw new Error(`At most ${MAX_PROVIDER_KEYS} Grok subscription accounts.`);
    if (accounts.length === 0) {
      await unsetProviderSecret("supergrok");
      return 0;
    }
    await setProviderKeys(
      "supergrok",
      accounts.map(({ value }) => value),
      Math.max(0, accounts.findIndex(({ active }) => active)),
      accounts.filter(({ disabled }) => disabled).map(({ value }) => value),
    );
    return accounts.length;
  });
}

export async function removeSupergrokAccounts(): Promise<void> {
  await withSupergrokAccountLock(() => unsetProviderSecret("supergrok"));
}
