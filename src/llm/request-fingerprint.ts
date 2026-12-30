import { createHash, type Hash } from "node:crypto";
import { opencodeGoWireApi } from "./opencode-go-catalog.js";
import { modelCatalogFacts } from "./capabilities.js";
import { isGateway } from "./gateways/registry.js";
import { customDefinitionFor } from "./custom-profile-resolver.js";
import { gatewayWire } from "./gateways/routes.js";
import { sessionAffinityIdentity } from "./session-affinity.js";

import type {
  GenerationAttemptInput,
  RequestFingerprintPrefix,
  RequestFingerprintSection,
  RequestFingerprintSectionKind,
  RequestFingerprintSerializerId,
  RequestFingerprintV1,
} from "../types.js";

export const REQUEST_FINGERPRINT_VERSION = 1 as const;
export const REQUEST_FINGERPRINT_SERIALIZER_VERSION = 1 as const;

type JsonField = {
  readonly name: string;
  readonly start: number;
  readonly valueStart: number;
  readonly end: number;
};

type JsonRange = {
  readonly start: number;
  readonly end: number;
};

type SectionAccumulator = {
  readonly kind: RequestFingerprintSectionKind;
  readonly hash: Hash;
  byteLength: number;
  itemCount: number;
};

type HashChunk = string | Uint8Array;

function byteLength(chunk: HashChunk): number {
  return typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.length;
}

function updateHash(hash: Hash, chunk: HashChunk): Hash {
  return typeof chunk === "string" ? hash.update(chunk, "utf8") : hash.update(chunk);
}

function updateChunk(hash: Hash, chunk: HashChunk): number {
  const bytes = byteLength(chunk);
  hash.update(`${bytes}:`, "utf8");
  updateHash(hash, chunk);
  return bytes;
}

function sha256(chunk: HashChunk): string {
  return updateHash(createHash("sha256"), chunk).digest("hex");
}

function chainedSha256(previous: string | undefined, chunk: HashChunk): string {
  const hash = createHash("sha256");
  hash.update("clai.request-fingerprint.prefix.v1\0", "utf8");
  if (previous) hash.update(previous, "hex");
  updateChunk(hash, chunk);
  return hash.digest("hex");
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;

function isJsonWhitespace(code: number | undefined): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
}

function skipWhitespace(source: Buffer, index: number): number {
  let next = index;
  while (next < source.length && isJsonWhitespace(source[next])) next += 1;
  return next;
}

function scanJsonString(source: Buffer, start: number): number {
  if (source[start] !== QUOTE) throw new Error("expected JSON string");
  let cursor = start + 1;
  for (;;) {
    const quote = source.indexOf(QUOTE, cursor);
    if (quote === -1) throw new Error("unterminated JSON string");
    let backslashes = 0;
    while (
      quote - backslashes - 1 >= cursor &&
      source[quote - backslashes - 1] === BACKSLASH
    ) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) return quote + 1;
    cursor = quote + 1;
  }
}

function scanJsonValue(source: Buffer, start: number): number {
  const first = source[start];
  if (first === QUOTE) return scanJsonString(source, start);
  if (first !== OPEN_BRACE && first !== OPEN_BRACKET) {
    let end = start;
    while (end < source.length) {
      const code = source[end];
      if (
        isJsonWhitespace(code) ||
        code === COMMA ||
        code === CLOSE_BRACE ||
        code === CLOSE_BRACKET
      ) {
        break;
      }
      end += 1;
    }
    if (end === start) throw new Error("expected JSON value");
    return end;
  }

  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const code = source[index];
    if (code === QUOTE) {
      index = scanJsonString(source, index) - 1;
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      depth += 1;
    } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  throw new Error("unterminated JSON value");
}

function rootJsonFields(source: Buffer): readonly JsonField[] {
  let index = skipWhitespace(source, 0);
  if (source[index] !== OPEN_BRACE) throw new Error("expected JSON object");
  index = skipWhitespace(source, index + 1);
  const fields: JsonField[] = [];
  while (source[index] !== CLOSE_BRACE) {
    const start = index;
    const keyEnd = scanJsonString(source, index);
    const name = JSON.parse(source.toString("utf8", index, keyEnd)) as string;
    index = skipWhitespace(source, keyEnd);
    if (source[index] !== COLON) throw new Error("expected JSON field separator");
    const valueStart = skipWhitespace(source, index + 1);
    const end = scanJsonValue(source, valueStart);
    fields.push({ name, start, valueStart, end });
    index = skipWhitespace(source, end);
    if (source[index] === COMMA) {
      index = skipWhitespace(source, index + 1);
      continue;
    }
    if (source[index] === CLOSE_BRACE) break;
    throw new Error("expected JSON field delimiter");
  }
  if (skipWhitespace(source, index + 1) !== source.length) {
    throw new Error("unexpected JSON suffix");
  }
  return fields;
}

function arrayElements(source: Buffer, range: JsonRange): readonly JsonRange[] {
  let index = skipWhitespace(source, range.start);
  if (source[index] !== OPEN_BRACKET) return [];
  index = skipWhitespace(source, index + 1);
  const elements: JsonRange[] = [];
  while (source[index] !== CLOSE_BRACKET) {
    const start = index;
    const end = scanJsonValue(source, start);
    elements.push({ start, end });
    index = skipWhitespace(source, end);
    if (source[index] === COMMA) {
      index = skipWhitespace(source, index + 1);
      continue;
    }
    if (source[index] === CLOSE_BRACKET) break;
    throw new Error("expected JSON array delimiter");
  }
  return elements;
}

function sectionKind(fieldName: string): RequestFingerprintSectionKind {
  if (fieldName === "system" || fieldName === "systemInstruction" || fieldName === "instructions") {
    return "instructions";
  }
  if (fieldName === "tools") return "tools";
  if (fieldName === "messages" || fieldName === "contents" || fieldName === "input") {
    return "history";
  }
  return "settings";
}

function serializerId(
  input: Pick<GenerationAttemptInput, "provider" | "model">,
  names?: ReadonlySet<string>,
): RequestFingerprintSerializerId {
  if (names?.has("contents")) return "gemini-generate-content";
  if (names?.has("input") && !names.has("messages")) return input.provider === "meta" ? "meta-responses" : "responses";
  if (isGateway(input.provider)) {
    return gatewayWire(input.provider, input.model, modelCatalogFacts(input.provider, input.model));
  }
  switch (input.provider) {
    case "anthropic":
      return "anthropic-messages";
    case "gemini":
      return "gemini-generate-content";
    case "meta":
      return "meta-responses";
    case "vercel":
    case "subq":
    case "grok":
    case "supergrok":
      return "responses";
    case "opencode-go":
      return opencodeGoWireApi(input.model);
    case "ollama":
      return "ollama-chat";
    case "aws-mantle":
      return /(?:^|[./-])(?:anthropic|claude)(?:[./-]|$)/i.test(input.model)
        ? "anthropic-messages"
        : "chat-completions";
    default:
      return customDefinitionFor(input.provider)?.api ?? "chat-completions";
  }
}

function freezeFingerprint(
  serializer: RequestFingerprintSerializerId,
  body: { byteLength: number; sha256: string },
  sections: readonly RequestFingerprintSection[],
  prefixes: readonly RequestFingerprintPrefix[],
  affinity?: RequestFingerprintV1["affinity"],
): RequestFingerprintV1 {
  return Object.freeze({
    version: REQUEST_FINGERPRINT_VERSION,
    serializer: Object.freeze({
      id: serializer,
      version: REQUEST_FINGERPRINT_SERIALIZER_VERSION,
    }),
    body: Object.freeze({ ...body }),
    sections: Object.freeze(sections.map((section) => Object.freeze({ ...section }))),
    prefixes: Object.freeze(prefixes.map((prefix) => Object.freeze({ ...prefix }))),
    ...(affinity ? { affinity: Object.freeze(affinity) } : {}),
  });
}

function wireOnlyFingerprint(
  input: Pick<GenerationAttemptInput, "provider" | "model">,
  body: string,
): RequestFingerprintV1 {
  return freezeFingerprint(
    serializerId(input),
    { byteLength: byteLength(body), sha256: sha256(body) },
    [],
    [
      {
        ordinal: 1,
        section: "wire",
        boundary: "wire",
        byteLength: byteLength(body),
        sha256: sha256(body),
      },
    ],
  );
}

type FingerprintRoute = Pick<GenerationAttemptInput, "provider" | "model">;
type Boundary = {
  readonly end: number;
  readonly itemStart?: number | undefined;
  readonly section: RequestFingerprintPrefix["section"];
  readonly boundary: RequestFingerprintPrefix["boundary"];
  readonly historyItems?: number | undefined;
};

const TRANSPORT_FIELDS = new Set([
  "stream", "stream_options", "max_tokens", "max_completion_tokens", "max_output_tokens", "store",
]);

function sectionAccumulator(kind: RequestFingerprintSectionKind): SectionAccumulator {
  return {
    kind, byteLength: 0, itemCount: 0,
    hash: createHash("sha256").update(`clai.request-fingerprint.section.${kind}.v1\0`, "utf8"),
  };
}

function generationControls(field: JsonField, bytes: Buffer): HashChunk {
  const value = bytes.subarray(field.start, field.end);
  if (field.name !== "generationConfig") return value;
  const { maxOutputTokens: _output, ...controls } = JSON.parse(bytes.toString("utf8", field.valueStart, field.end)) as Record<string, unknown>;
  return JSON.stringify(controls);
}

function describeWire(bytes: Buffer, fields: readonly JsonField[]) {
  const sections = new Map<RequestFingerprintSectionKind, SectionAccumulator>();
  const controls = createHash("sha256");
  const boundaries: Boundary[] = [];
  for (const field of fields) {
    const kind = sectionKind(field.name);
    let section = sections.get(kind);
    if (!section) {
      section = sectionAccumulator(kind);
      sections.set(kind, section);
    }
    const items = kind === "history" ? arrayElements(bytes, { start: field.valueStart, end: field.end }) : [];
    section.byteLength += updateChunk(section.hash, bytes.subarray(field.start, field.end));
    section.itemCount += items.length;
    if (kind === "settings" && !TRANSPORT_FIELDS.has(field.name)) updateChunk(controls, generationControls(field, bytes));
    for (const [index, item] of items.entries()) {
      boundaries.push({ end: item.end, itemStart: item.start, section: "history", boundary: "history-item", historyItems: index + 1 });
    }
    boundaries.push({ end: field.end, section: kind, boundary: "field", ...(kind === "history" ? { historyItems: items.length } : {}) });
  }
  boundaries.push({ end: bytes.length, section: "wire", boundary: "wire" });
  const fingerprints = [...sections.values()].map(section => ({
    section: section.kind, byteLength: section.byteLength, sha256: section.hash.digest("hex"),
    ...(section.kind === "history" ? { itemCount: section.itemCount } : {}),
  }));
  return { sections: fingerprints, boundaries, controlsSha256: controls.digest("hex") };
}

function wirePrefixes(bytes: Buffer, boundaries: readonly Boundary[]): RequestFingerprintPrefix[] {
  let cursor = 0;
  let previous: string | undefined;
  return boundaries.map(({ end, itemStart, section, boundary, historyItems }, index) => {
    previous = chainedSha256(previous, bytes.subarray(cursor, end));
    cursor = end;
    return {
      ordinal: index + 1, section, boundary, byteLength: end, sha256: previous,
      ...(historyItems === undefined ? {} : { historyItems }),
      ...(itemStart === undefined ? {} : { itemSha256: sha256(bytes.subarray(itemStart, end)) }),
    };
  });
}

export function fingerprintFinalRequest(
  input: FingerprintRoute,
  body: BodyInit | null | undefined,
  endpoint?: string,
): RequestFingerprintV1 | undefined {
  if (typeof body !== "string") return undefined;
  try {
    JSON.parse(body);
    const bytes = Buffer.from(body, "utf8");
    const fields = rootJsonFields(bytes);
    const serializer = serializerId(input, new Set(fields.map(field => field.name)));
    const routeSha256 = sha256(JSON.stringify([input.provider, input.model, serializer, endpoint, sessionAffinityIdentity()]));
    const { sections, boundaries, controlsSha256 } = describeWire(bytes, fields);
    return freezeFingerprint(serializer, { byteLength: bytes.length, sha256: sha256(bytes) }, sections, wirePrefixes(bytes, boundaries), {
      routeSha256, controlsSha256,
    });
  } catch {
    return wireOnlyFingerprint(input, body);
  }
}

export type PrefixAffinityClassification =
  | "exact_append_eligible"
  | "partial_prefix_eligible"
  | "not_eligible"
  | "unknown";

function historyItemDigests(fingerprint: RequestFingerprintV1): string[] {
  return fingerprint.prefixes.flatMap(prefix => prefix.itemSha256 ? [prefix.itemSha256] : []);
}

function sectionSha256(fingerprint: RequestFingerprintV1, section: RequestFingerprintSectionKind): string | undefined {
  return fingerprint.sections.find(entry => entry.section === section)?.sha256;
}

export function compareRequestPrefixes(prior: RequestFingerprintV1 | undefined, next: RequestFingerprintV1 | undefined) {
  const unknown = { classification: "unknown", sharedItems: 0, priorItems: 0 } as const;
  if (!prior?.affinity || !next?.affinity) return unknown;
  const previous = historyItemDigests(prior);
  const current = historyItemDigests(next);
  let sharedItems = 0;
  while (sharedItems < previous.length && previous[sharedItems] === current[sharedItems]) sharedItems++;
  const shared = { sharedItems, priorItems: previous.length };
  if (prior.affinity.routeSha256 !== next.affinity.routeSha256 || prior.serializer.version !== next.serializer.version) {
    return { ...shared, classification: "not_eligible", divergence: "route" } as const;
  }
  for (const part of ["instructions", "tools"] as const) {
    if (sectionSha256(prior, part) !== sectionSha256(next, part)) return { ...shared, classification: "not_eligible", divergence: part } as const;
  }
  if (prior.affinity.controlsSha256 !== next.affinity.controlsSha256) {
    return { ...shared, classification: "not_eligible", divergence: "controls" } as const;
  }
  if (!previous.length) return unknown;
  if (sharedItems === previous.length) return { ...shared, classification: "exact_append_eligible" } as const;
  return { ...shared, classification: sharedItems > 0 ? "partial_prefix_eligible" : "not_eligible", divergence: "history" } as const;
}

export function classifyPrefixAffinity(prior: RequestFingerprintV1 | undefined, next: RequestFingerprintV1 | undefined): PrefixAffinityClassification {
  return compareRequestPrefixes(prior, next).classification;
}
