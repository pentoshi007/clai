import { asRecord, type CatalogFacts, type CatalogReasoningFacts } from "../catalog-facts.js";
import { grokReasoningFacts } from "../grok-models.js";
import { textValue } from "./supergrok-credential.js";

type Row = Readonly<Record<string, unknown>>;

function catalogField(row: Row, ...names: readonly string[]): unknown {
  for (const source of [row, asRecord(row._meta)]) {
    for (const name of names) {
      const value = source?.[name];
      if (value !== undefined && value !== null) return value;
    }
  }
  return undefined;
}

function tokenLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function contextLimit(row: Row): number | undefined {
  const single = tokenLimit(catalogField(row, "context_window", "contextWindow", "totalContextTokens", "context_length"));
  if (single) return single;
  const choices = catalogField(row, "context_windows", "contextWindows");
  return Array.isArray(choices) ? choices.map(tokenLimit).find((limit) => limit !== undefined) : undefined;
}

function lowercaseList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [...new Set(value.flatMap((item) => textValue(item)?.toLowerCase() ?? []))];
}

function reasoningMenu(options: readonly unknown[], advertisedDefault: unknown): CatalogReasoningFacts {
  const entries = options.flatMap((option) => {
    const record = asRecord(option);
    const effort = textValue(record?.value ?? option)?.toLowerCase();
    return effort ? [{ effort, preferred: record?.default === true }] : [];
  });
  const efforts = [...new Set(entries.map(({ effort }) => effort))];
  const preferred = entries.find((entry) => entry.preferred)?.effort ?? textValue(advertisedDefault)?.toLowerCase();
  return grokReasoningFacts(efforts, preferred && efforts.includes(preferred) ? preferred : undefined);
}

function reasoningFacts(row: Row): CatalogReasoningFacts | undefined {
  const defaultEffort = catalogField(row, "reasoning_effort", "reasoningEffort");
  const menu = catalogField(row, "reasoning_efforts", "reasoningEfforts");
  if (Array.isArray(menu) && menu.length > 0) return reasoningMenu(menu, defaultEffort);
  const capabilities = asRecord(row.capabilities);
  if (Array.isArray(capabilities?.reasoning_effort)) return reasoningMenu(capabilities.reasoning_effort, capabilities.default_reasoning_effort);
  if (catalogField(row, "supports_reasoning_effort", "supportsReasoningEffort") === false) return grokReasoningFacts([], undefined, true);
  return undefined;
}

function supportsVision(row: Row): boolean | undefined {
  const inputs = lowercaseList(catalogField(row, "input_modalities", "inputModalities"));
  if (inputs) return inputs.includes("image");
  const declared = catalogField(row, "supports_vision", "supportsVision", "supports_image_input", "supportsImageInput");
  return typeof declared === "boolean" ? declared : undefined;
}

function parseModel(value: unknown): CatalogFacts | undefined {
  const row = asRecord(value);
  if (!row || catalogField(row, "hidden") === true) return undefined;
  const id = textValue(catalogField(row, "model", "modelId", "id"));
  if (!id || !/^[\w.:-]+$/.test(id)) return undefined;
  const outputs = lowercaseList(catalogField(row, "output_modalities", "outputModalities"));
  if (outputs && !outputs.includes("text")) return undefined;
  return {
    id,
    contextTokens: contextLimit(row),
    maxOutputTokens: tokenLimit(catalogField(row, "max_completion_tokens", "maxCompletionTokens")),
    reasoning: reasoningFacts(row),
    vision: supportsVision(row),
    tools: catalogField(row, "supports_function_calling", "supportsFunctionCalling") !== false,
  };
}

export function parseSupergrokCatalog(payload: unknown): CatalogFacts[] {
  const body = asRecord(payload);
  const rows = [payload, body?.data, body?.models].find(Array.isArray) ?? [];
  const models = new Map<string, CatalogFacts>();
  for (const row of rows) {
    const facts = parseModel(row);
    if (facts && !models.has(facts.id)) models.set(facts.id, facts);
  }
  return [...models.values()];
}

export function mergeSupergrokCatalogs(primary: readonly CatalogFacts[], supplement: readonly CatalogFacts[]): CatalogFacts[] {
  if (primary.length === 0) return [...supplement];
  const extras = new Map(supplement.map((facts) => [facts.id, facts]));
  return primary.map((facts) => {
    const extra = extras.get(facts.id);
    return {
      ...facts,
      contextTokens: facts.contextTokens ?? extra?.contextTokens,
      maxOutputTokens: facts.maxOutputTokens ?? extra?.maxOutputTokens,
      reasoning: facts.reasoning ?? extra?.reasoning,
      vision: facts.vision ?? extra?.vision,
      tools: facts.tools !== false && extra?.tools !== false,
    };
  });
}
