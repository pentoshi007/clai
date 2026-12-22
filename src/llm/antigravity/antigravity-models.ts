import type { ReasoningPreference } from "../../types.js";
import { nearestAcceptedEffort } from "../reasoning-controls.js";

export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-helium";
export const ANTIGRAVITY_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;

export type AntigravityEffort = (typeof EFFORT_ORDER)[number];
export type AntigravityThinkingLevel = "LOW" | "MEDIUM" | "HIGH" | 100 | 200;

export interface AntigravityModelMetadata {
  readonly id: string;
  readonly displayName: string;
  readonly modelEnum?: string | undefined;
  readonly thinkingLevel: AntigravityThinkingLevel;
  readonly maxTokens: number;
  readonly maxOutputTokens: number;
  readonly supportsImages: boolean;
  readonly supportsThinking: boolean;
  readonly supportedEfforts: readonly string[];
  readonly live?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly recommended?: boolean | undefined;
}

const STATIC_MODEL_DEFAULTS = {
  maxTokens: 1_048_576,
  maxOutputTokens: 262_144,
  supportsImages: true,
  supportsThinking: true,
  supportedEfforts: ANTIGRAVITY_EFFORTS,
} as const;

export const ANTIGRAVITY_STATIC_MODELS: readonly AntigravityModelMetadata[] = [
  {
    id: "gemini-helium-high",
    displayName: "Gemini Helium (High)",
    modelEnum: "MODEL_PLACEHOLDER_M556",
    thinkingLevel: "HIGH",
    recommended: true,
    ...STATIC_MODEL_DEFAULTS,
  },
  {
    id: "gemini-helium-xhigh",
    displayName: "Gemini Helium (XHigh)",
    modelEnum: "MODEL_PLACEHOLDER_M559",
    thinkingLevel: 100,
    recommended: true,
    ...STATIC_MODEL_DEFAULTS,
  },
  {
    id: "gemini-helium-medium",
    displayName: "Gemini Helium (Medium)",
    modelEnum: "MODEL_PLACEHOLDER_M557",
    thinkingLevel: "MEDIUM",
    recommended: true,
    ...STATIC_MODEL_DEFAULTS,
  },
  {
    id: "gemini-helium-low",
    displayName: "Gemini Helium (Low)",
    modelEnum: "MODEL_PLACEHOLDER_M558",
    thinkingLevel: "LOW",
    recommended: true,
    ...STATIC_MODEL_DEFAULTS,
  },
  {
    id: "gemini-4-hydrogen-high",
    displayName: "Gemini Hydrogen (High)",
    modelEnum: "MODEL_PLACEHOLDER_M525",
    thinkingLevel: "HIGH",
    recommended: true,
    ...STATIC_MODEL_DEFAULTS,
  },
  {
    id: "gemini-4-hydrogen-xhigh",
    displayName: "Gemini Hydrogen (XHigh)",
    modelEnum: "MODEL_PLACEHOLDER_M528",
    thinkingLevel: 100,
    recommended: true,
    ...STATIC_MODEL_DEFAULTS,
  },
  {
    id: "gemini-4-hydrogen-medium",
    displayName: "Gemini Hydrogen (Medium)",
    modelEnum: "MODEL_PLACEHOLDER_M526",
    thinkingLevel: "MEDIUM",
    recommended: true,
    ...STATIC_MODEL_DEFAULTS,
  },
  {
    id: "gemini-4-hydrogen-low",
    displayName: "Gemini Hydrogen (Low)",
    modelEnum: "MODEL_PLACEHOLDER_M527",
    thinkingLevel: "LOW",
    recommended: true,
    ...STATIC_MODEL_DEFAULTS,
  },
];

const ANTIGRAVITY_STATIC_BASE_MODELS: readonly AntigravityModelMetadata[] = [
  {
    id: "gemini-helium",
    displayName: "Gemini Helium",
    modelEnum: "MODEL_PLACEHOLDER_M556",
    thinkingLevel: "HIGH",
    recommended: true,
    ...STATIC_MODEL_DEFAULTS,
  },
  {
    id: "gemini-4-hydrogen",
    displayName: "Gemini Hydrogen",
    modelEnum: "MODEL_PLACEHOLDER_M525",
    thinkingLevel: "HIGH",
    recommended: true,
    ...STATIC_MODEL_DEFAULTS,
  },
];

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function antigravityBaseModelId(model: string): string {
  return model.trim().replace(EFFORT_SUFFIX_RE, "");
}

export function antigravityModelEffortSuffix(model: string): AntigravityEffort | undefined {
  const suffix = EFFORT_SUFFIX_RE.exec(model.trim())?.[1]?.toLowerCase();
  return suffix as AntigravityEffort | undefined;
}

export function antigravityThinkingLevelFromCatalog(value: unknown): AntigravityThinkingLevel {
  if (value === 200) return 200;
  if (value === 100) return 100;
  if (value === 1) return "LOW";
  if (value === 2) return "MEDIUM";
  return "HIGH";
}

export function antigravityEffortForThinkingLevel(
  level: AntigravityThinkingLevel,
): AntigravityEffort {
  if (level === "LOW") return "low";
  if (level === "MEDIUM") return "medium";
  if (level === 100) return "xhigh";
  if (level === 200) return "max";
  return "high";
}

export function antigravityThinkingLevelForEffort(
  effort: string | undefined,
): AntigravityThinkingLevel | undefined {
  switch (effort?.trim().toLowerCase()) {
    case "low":
      return "LOW";
    case "medium":
      return "MEDIUM";
    case "high":
      return "HIGH";
    case "xhigh":
      return 100;
    case "max":
      return 200;
    default:
      return undefined;
  }
}

const liveModels = new Map<string, AntigravityModelMetadata>();
let liveDefaultModel: string | undefined;
const staticModels = new Map<string, AntigravityModelMetadata>(
  [...ANTIGRAVITY_STATIC_MODELS, ...ANTIGRAVITY_STATIC_BASE_MODELS].map((model) => [
    model.id.toLowerCase(),
    model,
  ]),
);

function thinkingLevelFromModelId(id: string): AntigravityThinkingLevel | undefined {
  const suffix = antigravityModelEffortSuffix(id);
  return suffix ? antigravityThinkingLevelForEffort(suffix) : undefined;
}

function metadataFromEntry(
  id: string,
  entry: Record<string, unknown>,
  supportedEfforts: readonly string[],
): AntigravityModelMetadata {
  const displayName = stringValue(entry.displayName) ?? id;
  const modelEnum = stringValue(entry.model);
  const supportsThinking = entry.supportsThinking !== false;
  return {
    id,
    displayName,
    ...(modelEnum ? { modelEnum } : {}),
    thinkingLevel: supportsThinking
      ? thinkingLevelFromModelId(id) ?? antigravityThinkingLevelFromCatalog(entry.thinkingLevel)
      : "LOW",
    maxTokens: positiveInteger(entry.maxTokens) ?? 1_048_576,
    maxOutputTokens: positiveInteger(entry.maxOutputTokens) ?? 262_144,
    supportsImages: entry.supportsImages === true,
    supportsThinking,
    supportedEfforts: supportsThinking ? supportedEfforts : [],
    live: true,
    ...(entry.disabled === true ? { disabled: true } : {}),
    ...(entry.recommended === true ? { recommended: true } : {}),
  };
}

function syntheticModel(model: string): AntigravityModelMetadata {
  const suffix = antigravityModelEffortSuffix(model);
  const effort = suffix ?? "high";
  const level = antigravityThinkingLevelForEffort(effort) ?? "HIGH";
  return {
    id: model,
    displayName: model,
    thinkingLevel: level,
    ...STATIC_MODEL_DEFAULTS,
  };
}

export function antigravityModelMetadata(model: string): AntigravityModelMetadata {
  const trimmed = model.trim();
  const key = trimmed.toLowerCase();
  return liveModels.get(key) ?? staticModels.get(key) ?? syntheticModel(trimmed);
}

export function antigravityDefaultModel(): string {
  return liveDefaultModel ?? ANTIGRAVITY_DEFAULT_MODEL;
}

export function antigravityModelEfforts(model: string): readonly string[] {
  return antigravityModelMetadata(model).supportedEfforts;
}

export function antigravityModelEffort(model: string): AntigravityEffort {
  return antigravityEffortForThinkingLevel(antigravityModelMetadata(model).thinkingLevel);
}

export function antigravityThinkingLevel(
  model: string,
  thinking: ReasoningPreference | undefined,
): AntigravityThinkingLevel {
  const metadata = antigravityModelMetadata(model);
  if (thinking?.enabled && thinking.effort !== "none") {
    const effort = nearestAcceptedEffort(thinking.effort, metadata.supportedEfforts);
    const level = antigravityThinkingLevelForEffort(effort);
    if (level !== undefined) return level;
  }
  return metadata.thinkingLevel;
}

export function antigravityWireModel(
  model: string,
  thinking: ReasoningPreference | undefined,
): string {
  const trimmed = model.trim();
  const metadata = antigravityModelMetadata(trimmed);
  const effort =
    thinking?.enabled && thinking.effort !== "none"
      ? nearestAcceptedEffort(thinking.effort, metadata.supportedEfforts)
      : antigravityEffortForThinkingLevel(metadata.thinkingLevel);
  if (!effort) return trimmed;
  const candidate = `${antigravityBaseModelId(trimmed)}-${effort}`;
  const key = candidate.toLowerCase();
  return liveModels.has(key) || staticModels.has(key) ? candidate : trimmed;
}

export interface AntigravityModelCatalog {
  readonly listed: string[];
  readonly metadata: AntigravityModelMetadata[];
  readonly catalogEntries: Array<Record<string, unknown>>;
}

function sortEfforts(efforts: Iterable<string>): string[] {
  const unique = new Set(efforts);
  return EFFORT_ORDER.filter((effort) => unique.has(effort));
}

function effortsFromGroup(
  grouped: Record<string, unknown> | undefined,
  family: string,
): string[] | undefined {
  const group = asRecord(grouped?.[family]);
  const levels = Array.isArray(group?.supportedThinkingLevels)
    ? group.supportedThinkingLevels
    : [];
  const efforts = levels
    .map((level) => stringValue(asRecord(level)?.thinkingSuffix)?.toLowerCase())
    .filter(
      (effort): effort is string =>
        effort !== undefined && antigravityThinkingLevelForEffort(effort) !== undefined,
    );
  return efforts.length > 0 ? sortEfforts(efforts) : undefined;
}

function familyEfforts(
  grouped: Record<string, unknown> | undefined,
  models: readonly { id: string; supportsThinking: boolean }[],
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const model of models) {
    if (!model.supportsThinking) continue;
    const suffix = antigravityModelEffortSuffix(model.id);
    if (!suffix) continue;
    const base = antigravityBaseModelId(model.id);
    const efforts = map.get(base) ?? [];
    if (!efforts.includes(suffix)) efforts.push(suffix);
    map.set(base, efforts);
  }
  for (const [base, efforts] of map) {
    map.set(base, effortsFromGroup(grouped, base) ?? sortEfforts(efforts));
  }
  return map;
}

function effortsForModel(
  grouped: Record<string, unknown> | undefined,
  family: ReadonlyMap<string, readonly string[]>,
  id: string,
  supportsThinking: boolean,
): string[] {
  if (!supportsThinking) return [];
  const base = antigravityBaseModelId(id);
  const fromGroup = effortsFromGroup(grouped, base);
  if (fromGroup) return fromGroup;
  const fromFamily = family.get(base);
  if (fromFamily?.length) return [...fromFamily];
  const suffix = antigravityModelEffortSuffix(id);
  return suffix ? [suffix] : [];
}

function baseMetadata(
  baseId: string,
  variants: readonly AntigravityModelMetadata[],
  grouped: Record<string, unknown> | undefined,
  family: ReadonlyMap<string, readonly string[]>,
  defaultVariantId: string | undefined,
): AntigravityModelMetadata {
  const defaultVariant =
    variants.find((variant) => variant.id === defaultVariantId) ??
    variants.find((variant) => antigravityModelEffortSuffix(variant.id) === "high") ??
    variants[0]!;
  const group = asRecord(grouped?.[baseId]);
  const efforts =
    effortsFromGroup(grouped, baseId) ??
    family.get(baseId) ??
    sortEfforts(variants.flatMap((variant) => variant.supportedEfforts));
  const displayName =
    stringValue(group?.displayName) ??
    (defaultVariant.displayName
      .replace(/\s*\((?:low|medium|high|xhigh|max)\)\s*$/i, "")
      .trim() || baseId);
  return {
    id: baseId,
    displayName,
    ...(defaultVariant.modelEnum ? { modelEnum: defaultVariant.modelEnum } : {}),
    thinkingLevel: defaultVariant.thinkingLevel,
    maxTokens: defaultVariant.maxTokens,
    maxOutputTokens: defaultVariant.maxOutputTokens,
    supportsImages: defaultVariant.supportsImages,
    supportsThinking: defaultVariant.supportsThinking,
    supportedEfforts: defaultVariant.supportsThinking ? efforts : [],
    live: true,
  };
}

function collapseListedModels(
  variants: readonly string[],
  grouped: Record<string, unknown> | undefined,
): string[] {
  const listed: string[] = [];
  for (const id of variants) {
    const base = antigravityBaseModelId(id);
    const collapse =
      antigravityModelEffortSuffix(id) !== undefined &&
      (asRecord(grouped?.[base]) !== undefined ||
        staticModels.has(base.toLowerCase()) ||
        variants.some((other) => other !== id && antigravityBaseModelId(other) === base));
    const modelId = collapse ? base : id;
    if (!listed.includes(modelId)) listed.push(modelId);
  }
  return listed;
}

export function antigravityCatalogEntry(
  model: AntigravityModelMetadata,
): Record<string, unknown> {
  return {
    id: model.id,
    name: model.displayName,
    max_input_tokens: model.maxTokens,
    max_output_tokens: model.maxOutputTokens,
    vision: model.supportsImages,
    reasoning: {
      supported: model.supportsThinking,
      mandatory: model.supportsThinking,
      supported_efforts: [...model.supportedEfforts],
    },
  };
}

function staticCatalog(): AntigravityModelCatalog {
  liveDefaultModel = undefined;
  return {
    listed: ANTIGRAVITY_STATIC_BASE_MODELS.map((model) => model.id),
    metadata: [...ANTIGRAVITY_STATIC_MODELS, ...ANTIGRAVITY_STATIC_BASE_MODELS],
    catalogEntries: [...ANTIGRAVITY_STATIC_BASE_MODELS, ...ANTIGRAVITY_STATIC_MODELS].map(
      (model) => antigravityCatalogEntry(model),
    ),
  };
}

export function parseAntigravityModelCatalog(payload: unknown): AntigravityModelCatalog {
  const root = asRecord(payload);
  const models = asRecord(root?.models);
  if (!models) return staticCatalog();
  const grouped = asRecord(root?.groupedModels);
  const entries: Array<{ id: string; entry: Record<string, unknown>; supportsThinking: boolean }> =
    [];
  for (const [id, value] of Object.entries(models)) {
    const entry = asRecord(value);
    if (!entry) continue;
    entries.push({ id, entry, supportsThinking: entry.supportsThinking !== false });
  }
  const family = familyEfforts(grouped, entries);
  const parsed: AntigravityModelMetadata[] = [];
  for (const { id, entry, supportsThinking } of entries) {
    const metadata = metadataFromEntry(
      id,
      entry,
      effortsForModel(grouped, family, id, supportsThinking),
    );
    liveModels.set(id.toLowerCase(), metadata);
    parsed.push(metadata);
  }
  const byId = new Map(parsed.map((model) => [model.id, model]));
  const listedVariants: string[] = [];
  const sorts = Array.isArray(root?.agentModelSorts) ? root.agentModelSorts : [];
  for (const sort of sorts) {
    const groups = Array.isArray(asRecord(sort)?.groups) ? (asRecord(sort)?.groups as unknown[]) : [];
    for (const group of groups) {
      const modelIds = asRecord(group)?.modelIds;
      if (!Array.isArray(modelIds)) continue;
      for (const rawId of modelIds) {
        const id = stringValue(rawId);
        if (!id || listedVariants.includes(id)) continue;
        const metadata = byId.get(id);
        if (!metadata || metadata.disabled === true) continue;
        if (!metadata.displayName) continue;
        listedVariants.push(id);
      }
    }
  }
  if (listedVariants.length === 0) {
    for (const metadata of parsed) {
      if (metadata.disabled === true || !metadata.displayName) continue;
      if (metadata.recommended !== true) continue;
      listedVariants.push(metadata.id);
    }
  }
  if (listedVariants.length === 0) {
    listedVariants.push(...ANTIGRAVITY_STATIC_MODELS.map((model) => model.id));
  }
  const defaultVariantId = stringValue(root?.defaultAgentModelId);
  const listed = collapseListedModels(listedVariants, grouped);
  const defaultBase = defaultVariantId ? antigravityBaseModelId(defaultVariantId) : undefined;
  liveDefaultModel =
    defaultBase && listed.includes(defaultBase)
      ? defaultBase
      : (listed[0] ?? ANTIGRAVITY_DEFAULT_MODEL);
  const baseModels: AntigravityModelMetadata[] = [];
  for (const id of listed) {
    if (antigravityModelEffortSuffix(id)) continue;
    const variants = parsed.filter(
      (model) =>
        model.disabled !== true &&
        model.id !== id &&
        antigravityBaseModelId(model.id) === id,
    );
    if (variants.length === 0) continue;
    const metadata = baseMetadata(id, variants, grouped, family, defaultVariantId);
    liveModels.set(id.toLowerCase(), metadata);
    baseModels.push(metadata);
  }
  const catalogEntries: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const addEntry = (model: AntigravityModelMetadata | undefined): void => {
    if (!model || model.disabled === true || seen.has(model.id)) return;
    seen.add(model.id);
    catalogEntries.push(antigravityCatalogEntry(model));
  };
  for (const id of listed) {
    addEntry(liveModels.get(id.toLowerCase()) ?? byId.get(id) ?? staticModels.get(id.toLowerCase()));
  }
  for (const id of listedVariants) addEntry(byId.get(id) ?? staticModels.get(id.toLowerCase()));
  return { listed, metadata: [...parsed, ...baseModels], catalogEntries };
}

export function resetAntigravityModelCatalog(): void {
  liveModels.clear();
  liveDefaultModel = undefined;
}
