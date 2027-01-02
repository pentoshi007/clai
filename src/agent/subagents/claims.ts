import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { auditLog } from "../../store/logs.js";
import { fileKey } from "../../tools/fs.js";
import type { MutationTool } from "../../tools/fs/file-versions.js";
import { ClaimLedger, claimLedgerFile, type LedgerOutcome } from "./claim-ledger.js";
import { SubagentAdmissionError } from "./hacker-types.js";
import { displayScope, scopeContains, scopesOverlap } from "./scope.js";

export interface ClaimOwner {
  readonly session: string;
  readonly id: string;
  readonly title: string;
}

export type ClaimDecision = { readonly ok: true; readonly note?: string } | { readonly ok: false; readonly reason: string };

export interface ClaimPorts {
  readonly check: (paths: readonly string[], tool: MutationTool | "mcp") => Promise<ClaimDecision>;
  readonly grant: (paths: readonly string[], tool: MutationTool | "mcp") => Promise<ClaimDecision>;
  readonly ownerOf: (path: string, includeDescendants?: boolean) => ClaimOwner | undefined;
}

export const ownedWriteRefusal = (path: string, { title, id }: ClaimOwner): string =>
  `Write denied: ${path} belongs to subagent "${title}" (${id}). Ask the parent with main.send instead of editing it.`;

export interface ClaimReservation {
  readonly root: string;
  readonly scope: readonly string[];
  readonly sharedFiles: readonly string[];
  readonly claims: readonly string[];
  readonly fixed: boolean;
  readonly isolation: "shared" | "worktree";
  readonly held?: boolean | undefined;
}

interface OwnerQuery {
  readonly includeDescendants: boolean;
  readonly sharedModeOnly?: boolean;
  readonly except?: string;
}

interface Holder {
  readonly owner: ClaimOwner;
  readonly reservation: ClaimReservation;
  readonly sharedKeys: ReadonlySet<string>;
  readonly grown: Map<string, string>;
  granted: number;
  hinted: boolean;
  ledgerNoted: boolean;
  reserved: Promise<unknown>;
}

export const MAX_RUN_CLAIMS = 512;
const CLAIM_HINT_AFTER = 64;
const MANIFEST_NAMES: ReadonlySet<string> = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", ".yarnrc.yml",
  "bun.lock", "bun.lockb", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum", "go.work", "pyproject.toml", "poetry.lock", "uv.lock",
  "Pipfile", "Pipfile.lock", "Gemfile", "Gemfile.lock", "composer.json", "composer.lock",
]);

export const claimOwnerId = ({ session, id }: Pick<ClaimOwner, "session" | "id">): string => `${session}:${id}`;

export function gitRootOf(cwd: string): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

export const claimRoot = (cwd: string): string => gitRootOf(cwd) ?? resolve(cwd);

export function isManifestFile(path: string): boolean {
  const name = basename(path);
  return MANIFEST_NAMES.has(name) || /^requirements.*\.txt$/.test(name);
}

function ownsPath(holder: Holder, path: string): boolean {
  const key = fileKey(path);
  return holder.grown.has(key) || holder.sharedKeys.has(key) || scopeContains(holder.reservation.scope, path) || scopeContains([...holder.grown.values()], path);
}

function holds(holder: Holder, path: string, includeDescendants: boolean): boolean {
  const { scope } = holder.reservation;
  const grown = [...holder.grown.values()];
  if (holder.grown.has(fileKey(path)) || scopeContains(scope, path) || scopeContains(grown, path)) return true;
  if (!includeDescendants) return false;
  return Boolean(scopesOverlap([path], scope, true)) || grown.some((claim) => scopeContains([path], claim));
}

function overlapError(other: Holder, overlap: string): Error {
  const { title, id } = other.owner;
  if (other.reservation.held) {
    return new Error(`Scope overlaps subagent "${title}" (${id}) whose changes await integration at ${overlap}. Apply or discard them with subagent.integrate first.`);
  }
  return new SubagentAdmissionError(`Scope overlaps running subagent "${title}" (${id}) at ${overlap}. Give each implementation child a disjoint scope.`);
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

export class ClaimRegistry {
  private readonly holders = new Map<string, Holder>();
  private readonly ledgers = new Map<string, ClaimLedger | undefined>();
  private readonly ledgerQueues = new Map<string, Promise<void>>();

  constructor(private readonly ledgerFor?: (root: string) => ClaimLedger | undefined) {}

  reserve(owner: ClaimOwner, reservation: ClaimReservation): Promise<{ readonly dropped: readonly string[] }> {
    const id = claimOwnerId(owner);
    this.assertFree(id, reservation);
    const dropped = reservation.claims.filter((path) => this.holderOf(path, { includeDescendants: false, except: id }));
    const kept = reservation.claims.filter((path) => !dropped.includes(path));
    const holder: Holder = {
      owner, reservation, sharedKeys: new Set(reservation.sharedFiles.map(fileKey)),
      grown: new Map(kept.map((path) => [fileKey(path), path])), granted: 0, hinted: false, ledgerNoted: false, reserved: Promise.resolve(),
    };
    this.holders.set(id, holder);
    const reserved = this.publish(holder).then(({ refusal, unclaimed }) => {
      for (const path of unclaimed) holder.grown.delete(fileKey(path));
      if (!refusal) return { dropped: [...dropped, ...unclaimed] };
      if (this.holders.get(id) === holder) this.holders.delete(id);
      throw new SubagentAdmissionError(refusal);
    });
    holder.reserved = reserved.catch(() => undefined);
    return reserved;
  }

  async check(ownerId: string, paths: readonly string[], tool: MutationTool | "mcp"): Promise<ClaimDecision> {
    return this.decide(ownerId, paths, tool);
  }

  async grant(ownerId: string, paths: readonly string[], tool: MutationTool | "mcp"): Promise<ClaimDecision> {
    await this.holders.get(ownerId)?.reserved;
    const decision = this.decide(ownerId, paths, tool);
    const holder = this.holders.get(ownerId);
    if (!decision.ok || !holder) return decision;
    const added = [...new Map(paths.map((path) => [fileKey(path), path])).values()].filter((path) => this.claimable(holder, path));
    if (!added.length) return decision;
    if (holder.grown.size + added.length > MAX_RUN_CLAIMS) {
      return { ok: false, reason: `Claim limit reached (${MAX_RUN_CLAIMS} files). Stop and report what remains under Handoff.` };
    }
    for (const path of added) holder.grown.set(fileKey(path), path);
    const { refusal, unclaimed, unavailable } = await this.publish(holder);
    for (const path of refusal ? added : unclaimed) holder.grown.delete(fileKey(path));
    if (refusal) return { ok: false, reason: refusal };
    return { ok: true, note: this.grantNote(holder, added.filter((path) => !unclaimed.includes(path)), unclaimed, unavailable) };
  }

  ownerOf(path: string, options: OwnerQuery): ClaimOwner | undefined {
    return this.holderOf(path, options)?.owner;
  }

  claims(ownerId: string): readonly string[] {
    return [...this.holders.get(ownerId)?.grown.values() ?? []];
  }

  async release(ownerId: string): Promise<void> {
    const holder = this.holders.get(ownerId);
    if (!holder) return;
    this.holders.delete(ownerId);
    const ledger = this.ledger(holder.reservation.root);
    if (!ledger) return;
    await this.inLedgerOrder(ownerId, () => ledger.withdraw(ownerId)).catch((error: unknown) => this.logLedgerFailure(ownerId, error));
  }

  private assertFree(id: string, { scope, sharedFiles }: ClaimReservation): void {
    for (const [otherId, other] of this.holders) {
      if (otherId === id) continue;
      const taken = [...other.reservation.scope, ...other.grown.values()];
      const overlap = scopesOverlap(scope, taken) ?? scopesOverlap(sharedFiles, taken) ?? scopesOverlap(scope, other.reservation.sharedFiles);
      if (overlap) throw overlapError(other, overlap);
    }
  }

  private holderOf(path: string, { includeDescendants, sharedModeOnly = false, except }: OwnerQuery): Holder | undefined {
    for (const [id, holder] of this.holders) {
      const skipped = id === except || (sharedModeOnly && holder.reservation.isolation !== "shared");
      if (!skipped && holds(holder, path, includeDescendants)) return holder;
    }
    return undefined;
  }

  private decide(ownerId: string, paths: readonly string[], tool: MutationTool | "mcp"): ClaimDecision {
    const holder = this.holders.get(ownerId);
    if (!holder) return { ok: false, reason: "Write denied: this subagent holds no claims. Ask the parent with main.send." };
    for (const path of paths) {
      const reason = this.refusal(holder, ownerId, path, tool === "fs.delete" || tool === "mcp");
      if (reason) return { ok: false, reason };
    }
    return { ok: true };
  }

  private refusal(holder: Holder, ownerId: string, path: string, includeDescendants: boolean): string | undefined {
    const other = this.holderOf(path, { includeDescendants, except: ownerId });
    if (other) return ownedWriteRefusal(path, other.owner);
    if (!holder.reservation.fixed || ownsPath(holder, path)) return undefined;
    const { scope, root } = holder.reservation;
    return `Write denied: ${path} is outside your owned scope (${displayScope(scope, root).join(", ")}). Do not work around this; describe the needed change under Handoff.`;
  }

  private claimable(holder: Holder, path: string): boolean {
    if (ownsPath(holder, path) || isManifestFile(path)) return false;
    const key = fileKey(path);
    return ![...this.holders.values()].some((other) => other.sharedKeys.has(key));
  }

  private grantNote(holder: Holder, added: readonly string[], unclaimed: readonly string[], unavailable: boolean): string {
    holder.granted += added.length;
    const notes = added.map((path) => `Claimed ${path}.`);
    for (const path of unclaimed) notes.push(`Not claimed: ${path} is shared by a subagent of another clai session.`);
    if (unavailable && !holder.ledgerNoted) {
      holder.ledgerNoted = true;
      notes.push("The claim ledger was busy, so other clai sessions see this claim only after your next claim or release.");
    }
    if (!holder.hinted && holder.granted > CLAIM_HINT_AFTER) {
      holder.hinted = true;
      notes.push(`You have claimed ${CLAIM_HINT_AFTER} files outside your scope. If this is wider than the assignment, stop and report.`);
    }
    return notes.join(" ");
  }

  private async publish(holder: Holder): Promise<LedgerOutcome & { readonly unavailable: boolean }> {
    const ledger = this.ledger(holder.reservation.root);
    if (!ledger) return { unclaimed: [], unavailable: false };
    const { owner, reservation, grown } = holder;
    const publication = { ...owner, scope: reservation.scope, claims: [...grown.values()], sharedFiles: reservation.sharedFiles };
    try {
      const outcome = await this.inLedgerOrder(claimOwnerId(owner), () => ledger.publish(publication));
      return { ...outcome, unavailable: false };
    } catch (error) {
      this.logLedgerFailure(claimOwnerId(owner), error);
      return { unclaimed: [], unavailable: true };
    }
  }

  private inLedgerOrder<T>(ownerId: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.ledgerQueues.get(ownerId) ?? Promise.resolve()).then(operation);
    const settled = next.then(() => undefined, () => undefined);
    this.ledgerQueues.set(ownerId, settled);
    void settled.then(() => {
      if (this.ledgerQueues.get(ownerId) === settled) this.ledgerQueues.delete(ownerId);
    });
    return next;
  }

  private ledger(root: string): ClaimLedger | undefined {
    const key = fileKey(root);
    if (!this.ledgers.has(key)) this.ledgers.set(key, this.ledgerFor?.(root));
    return this.ledgers.get(key);
  }

  private logLedgerFailure(owner: string, error: unknown): void {
    void auditLog("subagent.claims.ledger_failed", { owner, error: errorText(error) }).catch(() => undefined);
  }
}

export const claimRegistry = new ClaimRegistry((root) => new ClaimLedger(claimLedgerFile(root)));
