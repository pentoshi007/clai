import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fixOwner, handlePermissionError } from "../os/permissions.js";
import { getUserHome } from "../os/user-identity.js";
import { getDataDir } from "./paths.js";
import { adoptLegacyFile } from "./legacy-location.js";
import { acquireStorageWriteLock } from "./history/jsonl-lock.js";
import { INVALID_SCOPE, parseScopeConfig, readScopeObject, type EngagementScope, type ScopeTargetLists } from "./scope-config.js";
import { assertDistinctScopeRules, normalizeScopeRules, targetMatchesScopeRules } from "./scope-targets.js";

export type { EngagementScope, ScopeTargetLists } from "./scope-config.js";
export { isLoopbackScopeTarget, normalizeScopeTarget } from "./scope-targets.js";

const scopeFile = process.env.CLAI_SCOPE_FILE ?? (process.env.VITEST_WORKER_ID
  ? join(tmpdir(), `clai-scope-${process.env.VITEST_WORKER_ID}.json`)
  : join(getUserHome(), ".clai", "scope.json"));

interface ScopeBinding {
  readonly bound: boolean;
  readonly scope: EngagementScope | undefined;
}

type ScopePatch = Partial<Omit<EngagementScope, "authorizedTargets">>;
const UNBOUND: ScopeBinding = { bound: false, scope: undefined };
const INVALID_BINDING: ScopeBinding = { bound: true, scope: INVALID_SCOPE };
const bindings = new Map<string, { stamp: string; binding: ScopeBinding }>();

async function readBinding(file: string, decode: (raw: unknown) => ScopeBinding): Promise<ScopeBinding> {
  let stamp: string | undefined;
  try {
    const info = await stat(file);
    if (!info.isFile()) return INVALID_BINDING;
    stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const cached = bindings.get(file);
    if (cached?.stamp === stamp) return cached.binding;
    const text = await readFile(file, "utf8");
    const binding = decode(text.trim() ? JSON.parse(text) : undefined);
    bindings.set(file, { stamp, binding });
    return binding;
  } catch (error) {
    bindings.delete(file);
    if (stamp === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return UNBOUND;
    if (stamp !== undefined && error instanceof SyntaxError) bindings.set(file, { stamp, binding: INVALID_BINDING });
    return INVALID_BINDING;
  }
}

async function writeBinding(file: string, raw: object | null): Promise<void> {
  const dir = dirname(file);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await fixOwner(dir);
    await writeFile(temporary, raw ? `${JSON.stringify(raw, null, 2)}\n` : "", { mode: 0o600, flag: "wx" });
    await fixOwner(temporary);
    await rename(temporary, file);
    bindings.delete(file);
  } catch (error) {
    handlePermissionError(error);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function loadScope(): Promise<EngagementScope | undefined> {
  if (!process.env.CLAI_SCOPE_FILE && !process.env.VITEST_WORKER_ID) {
    await adoptLegacyFile(scopeFile, join(getDataDir(), "scope.json"));
  }
  const binding = await readBinding(scopeFile, (raw) => ({ bound: true, scope: raw === undefined ? undefined : parseScopeConfig(raw) }));
  return binding.scope;
}

async function withScopeWrite<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const release = await acquireStorageWriteLock(`${file}.lock`, "engagement scope");
  try { return await operation(); }
  finally { await release(); }
}

async function updateStoredScope<T extends EngagementScope | undefined>(sessionId: string | undefined, select: (existing: EngagementScope | undefined) => T): Promise<T> {
  const file = sessionId ? getSessionScopePath(sessionId) : scopeFile;
  return withScopeWrite(file, async () => {
    const updated = select(await loadScopeForSession(sessionId));
    if (updated) assertDistinctScopeRules(updated.authorizedTargets, updated.excludedTargets);
    if (sessionId) await writeSessionBinding(sessionId, updated);
    else await writeBinding(file, updated ?? null);
    return updated;
  });
}

export async function saveScope(scope: EngagementScope): Promise<void> {
  const parsed = parseScopeConfig(scope);
  assertDistinctScopeRules(parsed.authorizedTargets, parsed.excludedTargets);
  await withScopeWrite(scopeFile, () => writeBinding(scopeFile, parsed));
}

export function clearScope(): Promise<void> {
  return withScopeWrite(scopeFile, () => writeBinding(scopeFile, null));
}

export function getScopePath(): string {
  return scopeFile;
}

export function getSessionScopePath(sessionId: string): string {
  const dir = process.env.CLAI_SCOPE_DIR?.trim() || join(getDataDir(), "scopes");
  return join(dir, `${encodeURIComponent(sessionId)}.json`);
}

function readSessionBinding(sessionId: string): Promise<ScopeBinding> {
  return readBinding(getSessionScopePath(sessionId), (value) => {
    const raw = readScopeObject(value);
    if (raw.version !== 1 || raw.sessionId !== sessionId) return INVALID_BINDING;
    return { bound: true, scope: raw.scope === null ? undefined : parseScopeConfig(raw.scope) };
  });
}

export async function getSessionScopeStatus(sessionId: string): Promise<{ source: "session" | "default"; scope: EngagementScope | undefined }> {
  const binding = await readSessionBinding(sessionId);
  if (binding.bound) return { source: "session", scope: binding.scope };
  return { source: "default", scope: await loadScope() };
}

export async function loadScopeForSession(sessionId: string | undefined): Promise<EngagementScope | undefined> {
  return sessionId ? (await getSessionScopeStatus(sessionId)).scope : loadScope();
}

async function writeSessionBinding(sessionId: string, scope: EngagementScope | undefined): Promise<void> {
  await writeBinding(getSessionScopePath(sessionId), {
    version: 1,
    sessionId,
    scope: scope ?? null,
    updatedAt: new Date().toISOString(),
  });
}

export async function saveSessionScope(sessionId: string, scope: EngagementScope): Promise<EngagementScope | undefined> {
  const normalized = scopeHasRules(scope) ? parseScopeConfig(scope) : undefined;
  return updateStoredScope(sessionId, () => normalized);
}

export async function clearSessionScope(sessionId: string): Promise<void> {
  await updateStoredScope(sessionId, () => undefined);
}

export function releaseSessionScope(sessionId: string): Promise<void> {
  const file = getSessionScopePath(sessionId);
  return withScopeWrite(file, async () => {
    await rm(file, { force: true });
    bindings.delete(file);
  });
}

function reviseScope(existing: EngagementScope | undefined, authorizedTargets: string[], patch: ScopePatch): EngagementScope {
  if (existing?.configurationError) throw new Error("Invalid saved scope. Define a new scope explicitly before editing it.");
  const now = new Date().toISOString();
  return parseScopeConfig({
    ...existing,
    ...patch,
    authorizedTargets,
    createdAt: existing?.createdAt ?? patch.createdAt ?? now,
    updatedAt: now,
  });
}

function requireTargets(targets: string[]): string[] {
  const rules = normalizeScopeRules(targets);
  if (!rules.length) throw new Error("No valid targets supplied");
  return rules;
}

function appendTargets(sessionId: string | undefined, targets: string[], patch: ScopePatch): Promise<EngagementScope> {
  const addition = requireTargets(targets);
  return updateStoredScope(sessionId, (existing) => reviseScope(existing, [...(existing?.authorizedTargets ?? []), ...addition], patch));
}

function replaceTargets(sessionId: string | undefined, targets: string[], patch: ScopePatch): Promise<EngagementScope | undefined> {
  const normalized = normalizeScopeRules(targets);
  return updateStoredScope(sessionId, (existing) => {
    const excludedTargets = patch.excludedTargets ?? existing?.excludedTargets;
    if (!normalized.length && !excludedTargets?.length && !existing?.configurationError) return undefined;
    return reviseScope(existing, normalized, patch);
  });
}

export async function addScopeTargets(targets: string[], patch: ScopePatch = {}): Promise<EngagementScope> {
  return appendTargets(undefined, targets, patch);
}

export async function replaceScopeTargets(targets: string[], patch: ScopePatch = {}): Promise<EngagementScope | undefined> {
  return replaceTargets(undefined, targets, patch);
}

export async function addSessionScopeTargets(sessionId: string, targets: string[], patch: ScopePatch = {}): Promise<EngagementScope> {
  return appendTargets(sessionId, targets, patch);
}

export async function replaceSessionScopeTargets(sessionId: string, targets: string[], patch: ScopePatch = {}): Promise<EngagementScope | undefined> {
  return replaceTargets(sessionId, targets, patch);
}

function mergeTargetLists(existing: EngagementScope | undefined, lists: ScopeTargetLists): EngagementScope {
  if (!scopeHasRules(lists)) throw new Error("No valid targets supplied");
  return reviseScope(existing, [...(existing?.authorizedTargets ?? []), ...lists.authorizedTargets], {
    excludedTargets: [...(existing?.excludedTargets ?? []), ...lists.excludedTargets],
  });
}

export function addScopeRules(lists: ScopeTargetLists, sessionId?: string): Promise<EngagementScope> {
  return updateStoredScope(sessionId, (existing) => mergeTargetLists(existing, lists));
}

export function addSessionScopeRules(sessionId: string, lists: ScopeTargetLists): Promise<EngagementScope> {
  return addScopeRules(lists, sessionId);
}

export function replaceSessionScopeRules(sessionId: string, lists: Partial<ScopeTargetLists>): Promise<EngagementScope | undefined> {
  return updateStoredScope(sessionId, (existing) => {
    const authorizedTargets = normalizeScopeRules(lists.authorizedTargets ?? existing?.authorizedTargets ?? []);
    const excludedTargets = normalizeScopeRules(lists.excludedTargets ?? existing?.excludedTargets ?? []);
    if (!authorizedTargets.length && !excludedTargets.length && !existing?.configurationError) return undefined;
    return reviseScope(existing, authorizedTargets, { excludedTargets });
  });
}

export function resetScopeCache(): void {
  bindings.clear();
}

export function resetSessionScopeCache(): void {
  for (const file of bindings.keys()) {
    if (file !== scopeFile) bindings.delete(file);
  }
}

export function scopeTargetStatus(target: string, scope: EngagementScope): "authorized" | "excluded" | "unlisted" {
  if (targetMatchesScopeRules(target, scope.excludedTargets ?? [])) return "excluded";
  return targetMatchesScopeRules(target, scope.authorizedTargets, true) ? "authorized" : "unlisted";
}

export function targetInScope(target: string, scope: EngagementScope): boolean {
  return scopeTargetStatus(target, scope) === "authorized";
}

export function scopeHasRules(scope: EngagementScope | undefined): scope is EngagementScope {
  return Boolean(scope && (scope.authorizedTargets.length || scope.excludedTargets?.length));
}

export function isScopeActive(scope: EngagementScope | undefined, now = Date.now()): scope is EngagementScope {
  if (!scopeHasRules(scope) || scope.configurationError) return false;
  return scope.expiresAt === undefined || now <= Date.parse(scope.expiresAt);
}
