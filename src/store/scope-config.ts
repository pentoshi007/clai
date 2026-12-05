import { normalizeScopeRules } from "./scope-targets.js";

export const SCOPE_PHASES = ["recon", "enumeration", "authentication", "exploitation", "post-exploitation"] as const;
export type ScopePhase = typeof SCOPE_PHASES[number];

export interface ScopeTargetLists {
  authorizedTargets: string[];
  excludedTargets: string[];
}

export interface EngagementScope {
  name?: string | undefined;
  authorizedTargets: string[];
  excludedTargets?: string[] | undefined;
  allowedPhases?: ScopePhase[] | undefined;
  allowedPorts?: number[] | undefined;
  allowedPaths?: string[] | undefined;
  allowedMethods?: string[] | undefined;
  maxRate?: number | undefined;
  maxConcurrency?: number | undefined;
  authorizationNote?: string | undefined;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
  expiresAt?: string | undefined;
  configurationError?: true | undefined;
}

export const INVALID_SCOPE: EngagementScope = Object.freeze({ authorizedTargets: [], configurationError: true });

export function readScopeObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a scope object");
  return value as Record<string, unknown>;
}

function optionalText(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`Invalid ${label}: expected text`);
  return value;
}

function optionalList<T>(value: unknown, label: string, parse: (item: unknown) => T): T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length) throw new Error(`Invalid ${label}: expected a non-empty list`);
  return [...new Set(value.map(parse))];
}

function readTargetList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`Invalid ${label}: expected a list`);
  return normalizeScopeRules(value);
}

function parsePhase(value: unknown): ScopePhase {
  const phase = SCOPE_PHASES.find((known) => known === value);
  if (!phase) throw new Error(`Invalid phase: choose from ${SCOPE_PHASES.join(", ")}`);
  return phase;
}

function parsePort(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error("Invalid port: expected an integer from 1 to 65535");
  }
  return value;
}

export function canonicalScopePath(value: string): string | undefined {
  const path = value.startsWith("/") ? value : `/${value}`;
  if (/[?#\\\s\x00-\x1f\x7f]|%2f|%5c|%25/i.test(path) || path.includes("//")) return undefined;
  const normalized = new URL(`http://scope.invalid${path}`).pathname;
  return normalized === path ? path : undefined;
}

function parsePath(value: unknown): string {
  const path = typeof value === "string" && value !== "" ? canonicalScopePath(value) : undefined;
  if (path === undefined) throw new Error("Invalid path: expected a canonical HTTP path prefix");
  return path;
}

function parseMethod(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Z]+$/i.test(value)) throw new Error("Invalid HTTP method");
  return value.toUpperCase();
}

function parseRate(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("Invalid max rate: expected a non-negative number");
  }
  return value;
}

function parseConcurrency(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("Invalid max concurrency: expected a positive integer");
  }
  return value;
}

function parseExpiry(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/i.test(value)) {
    throw new Error("Invalid expiry: use an ISO date or a timestamp with a timezone");
  }
  const day = value.slice(0, 10);
  if (!Number.isFinite(Date.parse(value)) || new Date(`${day}T00:00Z`).toISOString().slice(0, 10) !== day) {
    throw new Error("Invalid expiry: expected a valid calendar date");
  }
  return value;
}

export function parseScopeConfig(value: unknown): EngagementScope {
  const raw = readScopeObject(value);
  const authorizedTargets = readTargetList(raw.authorizedTargets, "authorized targets");
  const excludedTargets = raw.excludedTargets === undefined ? undefined : readTargetList(raw.excludedTargets, "excluded targets");
  if (!authorizedTargets.length && !excludedTargets?.length) throw new Error("No valid targets supplied");
  return {
    authorizedTargets,
    ...(excludedTargets ? { excludedTargets } : {}),
    ...definedFields({
      name: optionalText(raw.name, "engagement name"),
      allowedPhases: optionalList(raw.allowedPhases, "phases", parsePhase),
      allowedPorts: optionalList(raw.allowedPorts, "ports", parsePort),
      allowedPaths: optionalList(raw.allowedPaths, "paths", parsePath),
      allowedMethods: optionalList(raw.allowedMethods, "methods", parseMethod),
      maxRate: parseRate(raw.maxRate),
      maxConcurrency: parseConcurrency(raw.maxConcurrency),
      authorizationNote: optionalText(raw.authorizationNote, "authorization note"),
      createdAt: optionalText(raw.createdAt, "creation date"),
      updatedAt: optionalText(raw.updatedAt, "update date"),
      expiresAt: parseExpiry(raw.expiresAt),
    }),
  };
}

function definedFields<T extends object>(fields: T): Partial<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>;
}
