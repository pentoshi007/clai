import { sanitizeSubagentText } from "../../../store/subagents.js";
import type { DebriefClaim, DebriefDelta, DebriefPayload, DebriefPivot, ObservationScope } from "../hacker-types.js";

const MAX_ITEMS = 64;
const MAX_TEXT = 2048;
const MARKERS = ["FALSIFIED_CLAIMS", "OBSERVED_DELTAS", "ADJACENT_PIVOTS", "SPINOFF_SURFACES", "CREATED_FILES"] as const;

type Marker = (typeof MARKERS)[number];

export interface ParsedDebrief extends DebriefPayload {
  readonly unscopedNegatives: readonly string[];
}

const clean = (value: unknown, max = MAX_TEXT): string =>
  typeof value === "string" ? sanitizeSubagentText(value).slice(0, max) : "";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const markerPattern = (marker: Marker): RegExp =>
  new RegExp(`(?:^|\\n)[ \\t#*]*[-*]?[ \\t]*(?:\\*\\*)?${marker}(?:\\*\\*)?[ \\t]*(?:[:=]|\\|)[ \\t]*`);

const MARKER_PATTERNS: Readonly<Record<Marker, RegExp>> = Object.freeze({
  FALSIFIED_CLAIMS: markerPattern("FALSIFIED_CLAIMS"),
  OBSERVED_DELTAS: markerPattern("OBSERVED_DELTAS"),
  ADJACENT_PIVOTS: markerPattern("ADJACENT_PIVOTS"),
  SPINOFF_SURFACES: markerPattern("SPINOFF_SURFACES"),
  CREATED_FILES: markerPattern("CREATED_FILES"),
});

function markerIndex(text: string, marker: Marker, fromIndex = 0): number {
  const match = MARKER_PATTERNS[marker].exec(text.slice(fromIndex));
  if (!match) return -1;
  return fromIndex + match.index + match[0].indexOf(marker);
}

function sectionText(text: string, marker: Marker): string | undefined {
  const start = markerIndex(text, marker);
  if (start < 0) return undefined;
  const after = start + marker.length;
  const next = MARKERS.map((other) => other === marker ? -1 : markerIndex(text, other, after)).filter((index) => index >= 0);
  const end = next.length ? Math.min(...next) : text.length;
  return text.slice(after, end).replace(/^[\s:=*|]+/, "").trim();
}

function parseJsonArray(raw: string): readonly unknown[] | undefined {
  const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  if (!stripped.startsWith("[")) return undefined;
  try {
    const parsed: unknown = JSON.parse(stripped);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseItems(raw: string | undefined): readonly unknown[] {
  if (!raw) return [];
  const json = parseJsonArray(raw);
  if (json) return json;
  return raw.split("\n").map((line) => line.trim()).filter((line) => /^[-*]|\d+\./.test(line))
    .map((line) => line.replace(/^[-*]\s*|^\d+\.\s*/, "").trim()).filter(Boolean);
}

function stringList(value: unknown): readonly string[] {
  if (typeof value === "string") {
    return Object.freeze(value.split(/[,\s]+/).map((entry) => clean(entry)).filter(Boolean).slice(0, MAX_ITEMS));
  }
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(value.filter((entry): entry is string => typeof entry === "string").slice(0, MAX_ITEMS).map((entry) => clean(entry)));
}

function parseInlineJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function assignCoreSegment(record: Record<string, unknown>, key: string, value: string, primaryKey: string): boolean {
  if (key === primaryKey || key === "claim" || key === "delta" || key === "pivot") { record[primaryKey] = value; return true; }
  if (key === "evidence") { record.evidence = value; return true; }
  if (key === "field") { record.field = value; return true; }
  if (key === "reason") { record.reason = value; return true; }
  return false;
}

function assignExtraSegment(record: Record<string, unknown>, key: string, value: string): boolean {
  if (key === "host") { record.host = value; return true; }
  if (key === "surface_id" || key === "surfaceid") { record.surfaceId = value; return true; }
  if (key === "exchangeids" || key === "exchange_ids" || key === "exchanges") { record.exchangeIds = value; return true; }
  if (key === "observation_scope" || key === "observationscope") { record.observationScope = parseInlineJson(value); return true; }
  return false;
}

function assignSegmentField(record: Record<string, unknown>, rawKey: string, value: string, primaryKey: string): void {
  const key = rawKey.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (assignCoreSegment(record, key, value, primaryKey)) return;
  assignExtraSegment(record, key, value);
}

function keyValueSegments(text: string, primaryKey: string): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const part of text.split("|").map((part) => part.trim()).filter(Boolean)) {
    const match = /^([A-Za-z_ -]+)\s*:\s*([\s\S]*)$/.exec(part);
    if (!match) {
      if (record[primaryKey] === undefined && part) record[primaryKey] = part;
      continue;
    }
    assignSegmentField(record, match[1]!, match[2]!, primaryKey);
  }
  return record;
}

function asFieldRecord(value: unknown, primaryKey: string, labelPattern: RegExp): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return {};
  const stripped = value.replace(labelPattern, "").trim();
  return keyValueSegments(stripped, primaryKey);
}

function parseObservationScope(value: unknown): ObservationScope | undefined {
  const record = isRecord(value) ? value : parseInlineJson(value);
  if (!isRecord(record)) return undefined;
  const host = clean(record.host, 512);
  const path = clean(record.path, 512);
  if (!host && !path) return undefined;
  return Object.freeze({
    host, path, method: clean(record.method, 64), principal: clean(record.principal, 256), mode: clean(record.mode, 128),
    ...(typeof record.statusCode === "number" && Number.isSafeInteger(record.statusCode) ? { statusCode: record.statusCode } : {}),
    untestedDimensions: stringList(record.untestedDimensions),
  });
}

function parseClaim(value: unknown): DebriefClaim | undefined {
  const record = asFieldRecord(value, "claim", /^claim\s*:\s*/i);
  const claim = clean(record.claim ?? record.claim_text ?? record.text);
  if (!claim) return undefined;
  const scope = parseObservationScope(record.observation_scope ?? record.observationScope);
  return Object.freeze({
    claim, evidence: clean(record.evidence), exchangeIds: stringList(record.exchangeIds ?? record.exchange_ids),
    ...(scope ? { observationScope: scope } : {}),
  });
}

function parseDelta(value: unknown): DebriefDelta | undefined {
  const record = asFieldRecord(value, "delta", /^delta\s*:\s*/i);
  const delta = clean(record.delta ?? record.text);
  if (!delta) return undefined;
  return Object.freeze({ delta, field: clean(record.field), exchangeIds: stringList(record.exchangeIds ?? record.exchange_ids) });
}

function parsePivot(value: unknown): DebriefPivot | undefined {
  const record = asFieldRecord(value, "pivot", /^pivot\s*:\s*/i);
  const pivot = clean(record.pivot ?? record.text);
  if (!pivot) return undefined;
  return Object.freeze({
    pivot, reason: clean(record.reason), exchangeIds: stringList(record.exchangeIds ?? record.exchange_ids),
    ...(typeof record.host === "string" ? { host: clean(record.host) } : {}),
    ...(typeof record.surfaceId === "string" ? { surfaceId: clean(record.surfaceId) } : {}),
  });
}

function compact<T>(rawItems: readonly unknown[], parse: (item: unknown) => T | undefined): { readonly kept: readonly T[]; readonly excluded: number } {
  const valid = rawItems.map(parse).filter((item): item is T => item !== undefined);
  return { kept: Object.freeze(valid.slice(0, MAX_ITEMS)), excluded: Math.max(0, rawItems.length - Math.min(valid.length, MAX_ITEMS)) };
}

function unscoped(claims: readonly DebriefClaim[]): readonly string[] {
  return Object.freeze(claims.filter((claim) => !claim.evidence.trim() || !claim.observationScope).map((claim) => claim.claim));
}

export function parseDebrief(text: string): ParsedDebrief {
  const claims = compact(parseItems(sectionText(text, "FALSIFIED_CLAIMS")), parseClaim);
  const deltas = compact(parseItems(sectionText(text, "OBSERVED_DELTAS")), parseDelta);
  const pivots = compact(parseItems(sectionText(text, "ADJACENT_PIVOTS")), parsePivot);
  const spinoffItems = parseItems(sectionText(text, "SPINOFF_SURFACES"));
  const fileItems = parseItems(sectionText(text, "CREATED_FILES"));
  const spinoffs = stringList(spinoffItems);
  const files = stringList(fileItems);
  return Object.freeze({
    falsifiedClaims: claims.kept,
    observedDeltas: deltas.kept,
    adjacentPivots: pivots.kept,
    spinoffSurfaces: spinoffs,
    createdFiles: files,
    excludedEntries: claims.excluded + deltas.excluded + pivots.excluded + Math.max(0, spinoffItems.length - spinoffs.length) + Math.max(0, fileItems.length - files.length),
    unscopedNegatives: unscoped(claims.kept),
  });
}
