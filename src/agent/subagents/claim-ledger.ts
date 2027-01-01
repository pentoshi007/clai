import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { processIdentityTracker } from "../../os/process-identity.js";
import { processAlive } from "../../os/process-tree.js";
import { acquireStorageWriteLock } from "../../store/history/jsonl-lock.js";
import { getDataDir } from "../../store/paths.js";
import { fileKey } from "../../tools/fs.js";
import type { ClaimOwner } from "./claims.js";
import { scopesOverlap } from "./scope.js";

interface LedgerOwner {
  readonly pid: number;
  readonly identity?: string | undefined;
  readonly session: string;
  readonly id: string;
  readonly title: string;
  readonly entries: readonly string[];
  readonly shared: readonly string[];
}

export type LedgerPublication = ClaimOwner & {
  readonly scope: readonly string[];
  readonly claims: readonly string[];
  readonly sharedFiles: readonly string[];
};

export interface LedgerOutcome {
  readonly refusal?: string | undefined;
  readonly unclaimed: readonly string[];
}

const MAX_LEDGER_BYTES = 4 * 1024 * 1024;

export function claimLedgerFile(root: string): string {
  const digest = createHash("sha256").update(fileKey(root)).digest("hex").slice(0, 16);
  return join(getDataDir(), "claims", `${digest}.json`);
}

const strings = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");

function ledgerOwner(value: unknown): value is LedgerOwner {
  if (!value || typeof value !== "object") return false;
  const owner = value as LedgerOwner;
  const named = [owner.session, owner.id, owner.title].every((text) => typeof text === "string");
  const identified = owner.identity === undefined || typeof owner.identity === "string";
  return Number.isSafeInteger(owner.pid) && owner.pid > 0 && named && identified && strings(owner.entries) && strings(owner.shared);
}

function parseOwners(text: string | undefined): LedgerOwner[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as { owners?: unknown };
    return Array.isArray(parsed.owners) ? parsed.owners.filter(ledgerOwner) : [];
  } catch {
    return [];
  }
}

async function alive(owner: LedgerOwner): Promise<boolean> {
  if (owner.pid === process.pid) return true;
  if (!processAlive(owner.pid)) return false;
  if (!owner.identity) return true;
  return await processIdentityTracker.compareAsync(owner.pid, owner.identity, { refresh: true }) !== "mismatch";
}

async function liveOwners(owners: readonly LedgerOwner[]): Promise<LedgerOwner[]> {
  const checks = await Promise.all(owners.map(alive));
  return owners.filter((_, index) => checks[index]);
}

const sameOwner = (owner: LedgerOwner, session: string, id: string): boolean =>
  owner.pid === process.pid && owner.session === session && owner.id === id;

const foreignOwners = (owners: readonly LedgerOwner[]): LedgerOwner[] => owners.filter((owner) => owner.pid !== process.pid);

function sharedElsewhere(owners: readonly LedgerOwner[], claims: readonly string[]): string[] {
  const foreign = foreignOwners(owners);
  return claims.filter((claim) => foreign.some((other) => scopesOverlap([claim], other.shared)));
}

function foreignOverlap(owners: readonly LedgerOwner[], { scope, claims, sharedFiles }: LedgerPublication): string | undefined {
  const entries = [...scope, ...claims];
  for (const other of foreignOwners(owners)) {
    const overlap = scopesOverlap(entries, other.entries) ?? scopesOverlap(sharedFiles, other.entries) ?? scopesOverlap(scope, other.shared);
    if (overlap) return `Scope overlaps subagent "${other.title}" of another clai session (pid ${other.pid}) at ${overlap}.`;
  }
  return undefined;
}

export class ClaimLedger {
  constructor(private readonly file: string) {}

  async publish(publication: LedgerPublication): Promise<LedgerOutcome> {
    const identity = await processIdentityTracker.captureAsync(process.pid).catch(() => undefined);
    return this.update<LedgerOutcome>((owners) => {
      const unclaimed = sharedElsewhere(owners, publication.claims);
      const claims = publication.claims.filter((claim) => !unclaimed.includes(claim));
      const refusal = foreignOverlap(owners, { ...publication, claims });
      if (refusal) return { owners, result: { refusal, unclaimed: [] } };
      const { session, id, title, scope, sharedFiles } = publication;
      const entry: LedgerOwner = { pid: process.pid, ...(identity ? { identity } : {}), session, id, title, entries: [...scope, ...claims], shared: sharedFiles };
      return { owners: [...owners.filter((owner) => !sameOwner(owner, session, id)), entry], result: { unclaimed } };
    });
  }

  async withdraw(ownerId: string): Promise<void> {
    await this.update((owners) => ({
      owners: owners.filter((owner) => owner.pid !== process.pid || `${owner.session}:${owner.id}` !== ownerId),
      result: undefined,
    }));
  }

  async liveElsewhere(session: string, runId: string): Promise<{ readonly pid: number } | undefined> {
    const text = await readFile(this.file, "utf8").catch(() => undefined);
    const foreign = parseOwners(text).filter((entry) => entry.pid !== process.pid && entry.session === session && entry.id === runId);
    const [owner] = await liveOwners(foreign);
    return owner && { pid: owner.pid };
  }

  private async update<T>(change: (owners: readonly LedgerOwner[]) => { readonly owners: readonly LedgerOwner[]; readonly result: T }): Promise<T> {
    const release = await acquireStorageWriteLock(`${this.file}.lock`, "subagent claims");
    try {
      const text = await readFile(this.file, "utf8").catch(() => undefined);
      const current = await liveOwners(parseOwners(text && text.length <= MAX_LEDGER_BYTES ? text : undefined));
      const { owners, result } = change(current);
      await this.write(owners);
      return result;
    } finally {
      await release();
    }
  }

  private async write(owners: readonly LedgerOwner[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    await writeFile(temporary, JSON.stringify({ version: 1, owners }), { mode: 0o600 });
    await rename(temporary, this.file);
  }
}
