import { asRecord, parseCatalogFacts, type CatalogFacts } from "../catalog-facts.js";
import { WIRE_EFFORT_SCALE } from "../reasoning-controls.js";

type Entry = Record<string, unknown>;

function advertisedEfforts(entry: Entry, facts: CatalogFacts): readonly string[] | undefined {
  const reasoning = asRecord(entry.reasoning);
  const parameters = asRecord(entry.supported_parameters);
  const descriptor = asRecord(parameters?.reasoning_effort ?? entry.reasoning_effort);
  const raw = reasoning?.supported_efforts ?? entry.reasoning_efforts ?? reasoning?.efforts ??
    entry.supported_reasoning_efforts ?? descriptor?.enum ?? descriptor?.values ?? facts.reasoning?.supportedEfforts;
  if (Array.isArray(raw)) {
    const levels = new Set(raw.filter((level): level is string => typeof level === "string").map((level) => level.trim().toLowerCase()));
    return WIRE_EFFORT_SCALE.filter((level) => levels.has(level));
  }
  const effort = asRecord(asRecord(entry.capabilities)?.effort);
  if (!effort) return undefined;
  if (effort.supported === false) return [];
  return WIRE_EFFORT_SCALE.filter((level) => effort[level] === true || asRecord(effort[level])?.supported === true);
}

function reasoningFacts(entry: Entry, facts: CatalogFacts): CatalogFacts["reasoning"] {
  const thinking = asRecord(asRecord(entry.capabilities)?.thinking);
  if (asRecord(entry.reasoning)?.supported === false || entry.reasoning === false || thinking?.supported === false) {
    return { supported: false, supportedEfforts: [] };
  }
  const efforts = advertisedEfforts(entry, facts);
  if (!efforts && !facts.reasoning && !thinking?.supported) return undefined;
  return {
    ...facts.reasoning,
    supported: Boolean(efforts?.length || facts.reasoning?.supported || thinking?.supported === true),
    supportedEfforts: efforts,
  };
}

export function compatibleCatalogFacts(raw: unknown): CatalogFacts | undefined {
  const entry = asRecord(raw);
  if (!entry) return parseCatalogFacts(raw);
  const facts = parseCatalogFacts({
    ...entry,
    supports_image_input: entry.supports_image_input ?? entry.supportsImageInput,
    supports_tools: entry.supports_tools ?? entry.supportsTools,
    context_length: entry.context_length ?? entry.context_window_tokens ?? entry.max_context_tokens,
  });
  if (!facts) return undefined;
  return { ...facts, reasoning: reasoningFacts(entry, facts) };
}
