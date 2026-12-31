import {
  isHackerRole,
  type DebriefClaim,
  type DebriefDelta,
  type DebriefPayload,
  type DebriefPivot,
  type HackerSubagentRole,
  type ObservationScope,
  type ReviewQueuePriority,
  type ReviewState,
  type SurfaceLeaseMode,
  type TargetScopeClaim,
} from "./hacker-types.js";
import type { HackerAssignmentFields, SubagentAssignment } from "./types.js";

const REVIEW_STATES: readonly ReviewState[] = ["queued", "in_review", "accepted", "followup_sent", "archived"];
const LEASE_MODES: readonly SurfaceLeaseMode[] = ["read_only", "mutating", "disruptive"];
const MAX_LIST = 64;
const MAX_SCOPE_LIST = 256;
const MAX_TEXT = 512;
const MAX_DEBRIEF_ITEMS = 64;
const MAX_LINT_RETRIES = 10;

type Clean = (value: string, maximum: number) => string;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const textList = (value: unknown, max = MAX_LIST, maxChars = MAX_TEXT): readonly string[] | undefined => {
  if (!Array.isArray(value) || value.length > max) return undefined;
  if (!value.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= maxChars)) return undefined;
  return Object.freeze([...value]);
};

const optionalText = (value: unknown, max = MAX_TEXT): boolean =>
  value === undefined || (typeof value === "string" && value.length <= max);

export function validTargetScope(value: unknown): value is TargetScopeClaim {
  if (!isRecord(value)) return false;
  const scope = value as unknown as TargetScopeClaim;
  return textList(scope.surfaceIds, MAX_SCOPE_LIST) !== undefined
    && textList(scope.hosts, MAX_SCOPE_LIST) !== undefined
    && textList(scope.routePrefixes, MAX_SCOPE_LIST) !== undefined
    && textList(scope.vulnFamilies, MAX_SCOPE_LIST) !== undefined
    && textList(scope.accountIds, MAX_SCOPE_LIST) !== undefined
    && LEASE_MODES.includes(scope.leaseMode)
    && typeof scope.requiresBrowser === "boolean"
    && typeof scope.requiresOtpMail === "boolean";
}

function validObservationScope(value: unknown): value is ObservationScope {
  if (!isRecord(value)) return false;
  const scope = value as unknown as ObservationScope;
  return typeof scope.host === "string" && typeof scope.path === "string" && typeof scope.method === "string"
    && typeof scope.principal === "string" && typeof scope.mode === "string"
    && (scope.statusCode === undefined || Number.isSafeInteger(scope.statusCode))
    && textList(scope.untestedDimensions) !== undefined;
}

function validClaim(value: unknown): value is DebriefClaim {
  if (!isRecord(value)) return false;
  const claim = value as unknown as DebriefClaim;
  return typeof claim.claim === "string" && typeof claim.evidence === "string"
    && textList(claim.exchangeIds) !== undefined
    && (claim.observationScope === undefined || validObservationScope(claim.observationScope));
}

function validDelta(value: unknown): value is DebriefDelta {
  if (!isRecord(value)) return false;
  const delta = value as unknown as DebriefDelta;
  return typeof delta.delta === "string" && typeof delta.field === "string" && textList(delta.exchangeIds) !== undefined;
}

function validPivot(value: unknown): value is DebriefPivot {
  if (!isRecord(value)) return false;
  const pivot = value as unknown as DebriefPivot;
  return typeof pivot.pivot === "string" && typeof pivot.reason === "string"
    && optionalText(pivot.host) && optionalText(pivot.surfaceId) && textList(pivot.exchangeIds) !== undefined;
}

function validDebriefItems(debrief: DebriefPayload): boolean {
  return Array.isArray(debrief.falsifiedClaims) && debrief.falsifiedClaims.length <= MAX_DEBRIEF_ITEMS && debrief.falsifiedClaims.every(validClaim)
    && Array.isArray(debrief.observedDeltas) && debrief.observedDeltas.length <= MAX_DEBRIEF_ITEMS && debrief.observedDeltas.every(validDelta)
    && Array.isArray(debrief.adjacentPivots) && debrief.adjacentPivots.length <= MAX_DEBRIEF_ITEMS && debrief.adjacentPivots.every(validPivot);
}

export function validDebrief(value: unknown): value is DebriefPayload {
  if (!isRecord(value)) return false;
  const debrief = value as unknown as DebriefPayload;
  return validDebriefItems(debrief)
    && textList(debrief.spinoffSurfaces) !== undefined
    && textList(debrief.createdFiles) !== undefined
    && Number.isSafeInteger(debrief.excludedEntries) && debrief.excludedEntries >= 0;
}

function validReviewState(value: unknown): value is ReviewState {
  return typeof value === "string" && (REVIEW_STATES as readonly string[]).includes(value);
}

function validPriority(value: unknown): value is ReviewQueuePriority {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function validLintRetries(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_LINT_RETRIES;
}

function validHackerScopeFields(run: HackerAssignmentFields): boolean {
  return optionalText(run.targetDir, 4096)
    && (run.targetScope === undefined || validTargetScope(run.targetScope))
    && (run.requiredReferences === undefined || textList(run.requiredReferences) !== undefined)
    && (run.parentFindingIds === undefined || textList(run.parentFindingIds) !== undefined);
}

function validHackerReviewFields(run: HackerAssignmentFields): boolean {
  return (run.cleanRoom === undefined || typeof run.cleanRoom === "boolean")
    && (run.debrief === undefined || validDebrief(run.debrief))
    && (run.reviewState === undefined || validReviewState(run.reviewState))
    && (run.reviewPriority === undefined || validPriority(run.reviewPriority))
    && (run.lintRetries === undefined || validLintRetries(run.lintRetries));
}

export function validHackerFields(run: HackerAssignmentFields): boolean {
  if (run.role === undefined) return true;
  return isHackerRole(run.role) && validHackerScopeFields(run) && validHackerReviewFields(run);
}

function requireList(value: unknown, name: string, max = MAX_LIST): readonly string[] {
  const list = textList(value, max);
  if (!list) throw new Error(`${name} must be a list of at most ${max} non-empty strings.`);
  return list;
}

function requireScope(value: unknown): TargetScopeClaim {
  if (!validTargetScope(value)) throw new Error("targetScope is invalid.");
  return Object.freeze({
    surfaceIds: requireList(value.surfaceIds, "targetScope.surfaceIds", MAX_SCOPE_LIST),
    hosts: requireList(value.hosts, "targetScope.hosts", MAX_SCOPE_LIST),
    routePrefixes: requireList(value.routePrefixes, "targetScope.routePrefixes", MAX_SCOPE_LIST),
    vulnFamilies: requireList(value.vulnFamilies, "targetScope.vulnFamilies", MAX_SCOPE_LIST),
    accountIds: requireList(value.accountIds, "targetScope.accountIds", MAX_SCOPE_LIST),
    leaseMode: value.leaseMode,
    requiresBrowser: value.requiresBrowser,
    requiresOtpMail: value.requiresOtpMail,
  });
}

function parseHackerScopeAssignment(value: SubagentAssignment): HackerAssignmentFields {
  if (value.targetDir !== undefined && (typeof value.targetDir !== "string" || !value.targetDir.trim() || value.targetDir.length > 4096)) {
    throw new Error("targetDir must be a non-empty path of at most 4096 characters.");
  }
  return {
    ...(value.targetDir !== undefined ? { targetDir: value.targetDir } : {}),
    ...(value.targetScope !== undefined ? { targetScope: requireScope(value.targetScope) } : {}),
    ...(value.requiredReferences !== undefined ? { requiredReferences: requireList(value.requiredReferences, "requiredReferences") } : {}),
    ...(value.parentFindingIds !== undefined ? { parentFindingIds: requireList(value.parentFindingIds, "parentFindingIds") } : {}),
    ...(value.cleanRoom !== undefined ? { cleanRoom: optionalBoolean(value.cleanRoom, "cleanRoom") } : {}),
  };
}

function optionalBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean.`);
  return value;
}

function parseHackerReviewAssignment(value: SubagentAssignment): HackerAssignmentFields {
  return {
    ...(value.debrief !== undefined ? { debrief: validDebrief(value.debrief) ? value.debrief : (() => { throw new Error("debrief is invalid."); })() } : {}),
    ...(value.reviewState !== undefined ? { reviewState: validReviewState(value.reviewState) ? value.reviewState : invalidField("reviewState") } : {}),
    ...(value.reviewPriority !== undefined ? { reviewPriority: validPriority(value.reviewPriority) ? value.reviewPriority : invalidField("reviewPriority") } : {}),
    ...(value.lintRetries !== undefined ? { lintRetries: validLintRetries(value.lintRetries) ? value.lintRetries : invalidField("lintRetries") } : {}),
  };
}

function invalidField(name: string): never {
  throw new Error(`${name} is invalid.`);
}

export function parseHackerAssignment(value: SubagentAssignment): HackerAssignmentFields {
  if (value.role === undefined) return {};
  if (!isHackerRole(value.role)) throw new Error("role must be a hacker subagent role.");
  const role: HackerSubagentRole = value.role;
  return Object.freeze({ role, ...parseHackerScopeAssignment(value), ...parseHackerReviewAssignment(value) });
}

function cleanList(value: readonly string[] | undefined, clean: Clean): readonly string[] | undefined {
  return value === undefined ? undefined : Object.freeze(value.map((entry) => clean(entry, MAX_TEXT)));
}

function cleanScope(scope: TargetScopeClaim | undefined, clean: Clean): TargetScopeClaim | undefined {
  if (!scope || !validTargetScope(scope)) return undefined;
  return Object.freeze({
    surfaceIds: cleanList(scope.surfaceIds, clean)!,
    hosts: cleanList(scope.hosts, clean)!,
    routePrefixes: cleanList(scope.routePrefixes, clean)!,
    vulnFamilies: cleanList(scope.vulnFamilies, clean)!,
    accountIds: cleanList(scope.accountIds, clean)!,
    leaseMode: scope.leaseMode,
    requiresBrowser: scope.requiresBrowser,
    requiresOtpMail: scope.requiresOtpMail,
  });
}

function cleanObservationScope(scope: ObservationScope | undefined, clean: Clean): ObservationScope | undefined {
  if (!scope || !validObservationScope(scope)) return undefined;
  return Object.freeze({
    host: clean(scope.host, MAX_TEXT), path: clean(scope.path, MAX_TEXT), method: clean(scope.method, MAX_TEXT),
    principal: clean(scope.principal, MAX_TEXT), mode: clean(scope.mode, MAX_TEXT),
    ...(scope.statusCode !== undefined ? { statusCode: scope.statusCode } : {}),
    untestedDimensions: cleanList(scope.untestedDimensions, clean)!,
  });
}

function cleanClaims(claims: readonly DebriefClaim[], clean: Clean) {
  return Object.freeze(claims.map((claim) => Object.freeze({
    claim: clean(claim.claim, 2048), evidence: clean(claim.evidence, 2048),
    exchangeIds: cleanList(claim.exchangeIds, clean)!,
    ...(claim.observationScope ? { observationScope: cleanObservationScope(claim.observationScope, clean) } : {}),
  })));
}

function cleanDeltas(deltas: readonly DebriefDelta[], clean: Clean) {
  return Object.freeze(deltas.map((delta) => Object.freeze({
    delta: clean(delta.delta, 2048), field: clean(delta.field, MAX_TEXT), exchangeIds: cleanList(delta.exchangeIds, clean)!,
  })));
}

function cleanPivots(pivots: readonly DebriefPivot[], clean: Clean) {
  return Object.freeze(pivots.map((pivot) => Object.freeze({
    pivot: clean(pivot.pivot, 2048), reason: clean(pivot.reason, 2048),
    ...(pivot.host !== undefined ? { host: clean(pivot.host, MAX_TEXT) } : {}),
    ...(pivot.surfaceId !== undefined ? { surfaceId: clean(pivot.surfaceId, MAX_TEXT) } : {}),
    exchangeIds: cleanList(pivot.exchangeIds, clean)!,
  })));
}

export function cleanDebriefPayload(debrief: DebriefPayload, clean: Clean): DebriefPayload | undefined {
  if (!validDebrief(debrief)) return undefined;
  return Object.freeze({
    falsifiedClaims: cleanClaims(debrief.falsifiedClaims, clean),
    observedDeltas: cleanDeltas(debrief.observedDeltas, clean),
    adjacentPivots: cleanPivots(debrief.adjacentPivots, clean),
    spinoffSurfaces: cleanList(debrief.spinoffSurfaces, clean)!,
    createdFiles: cleanList(debrief.createdFiles, clean)!,
    excludedEntries: debrief.excludedEntries,
  });
}

function sanitizeHackerReviewFields(run: HackerAssignmentFields, clean: Clean): HackerAssignmentFields {
  const debrief = run.debrief ? cleanDebriefPayload(run.debrief, clean) : undefined;
  return {
    ...(debrief ? { debrief } : {}),
    ...(run.reviewState !== undefined && validReviewState(run.reviewState) ? { reviewState: run.reviewState } : {}),
    ...(run.reviewPriority !== undefined && validPriority(run.reviewPriority) ? { reviewPriority: run.reviewPriority } : {}),
    ...(run.lintRetries !== undefined && validLintRetries(run.lintRetries) ? { lintRetries: run.lintRetries } : {}),
  };
}

export function sanitizeHackerFields(run: HackerAssignmentFields, clean: Clean): HackerAssignmentFields {
  if (run.role === undefined || !isHackerRole(run.role)) return {};
  const scope = cleanScope(run.targetScope, clean);
  return {
    role: run.role,
    ...(run.targetDir !== undefined ? { targetDir: clean(run.targetDir, 4096) } : {}),
    ...(scope ? { targetScope: scope } : {}),
    ...(run.requiredReferences !== undefined ? { requiredReferences: cleanList(run.requiredReferences, clean) } : {}),
    ...(run.parentFindingIds !== undefined ? { parentFindingIds: cleanList(run.parentFindingIds, clean) } : {}),
    ...(run.cleanRoom !== undefined ? { cleanRoom: run.cleanRoom } : {}),
    ...sanitizeHackerReviewFields(run, clean),
  };
}
