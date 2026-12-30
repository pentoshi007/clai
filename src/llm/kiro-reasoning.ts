import {
  createReasoningArtifact,
} from "./reasoning-artifacts.js";
import { nearestAcceptedEffort } from "./reasoning-controls.js";
import type {
  CompletionRequest,
  ReasoningArtifact,
  ReasoningArtifactProvenance,
  ReasoningBlock,
  ReasoningEffort,
} from "../types.js";

const PLACEHOLDER_REASONING = /^[\s.\u2026]*$/;
const KIRO_REPLAY = { scope: "all-history", persistence: "all-turns" } as const;
const KIRO_NO_REPLAY = { scope: "none", persistence: "never" } as const;

export function isKiroReasoningPlaceholder(text: string): boolean {
  return PLACEHOLDER_REASONING.test(text);
}

export interface KiroReasoningAccumulator {
  push(chunk: string): void;
  sign(signature: string): void;
  redact(content: string): void;
  finish(): void;
  readonly text: string;
  readonly signature: string;
  readonly redactedContent: string;
  readonly opaque: boolean;
}

export function createKiroReasoningAccumulator(
  emit: (text: string) => void,
): KiroReasoningAccumulator {
  let text = "";
  let pending = "";
  let emitted = false;
  let signature = "";
  let redactedContent = "";
  const isOpaque = (): boolean =>
    Boolean(signature) && !emitted && isKiroReasoningPlaceholder(text);
  return {
    push(chunk) {
      if (!chunk) return;
      text += chunk;
      if (!emitted && isKiroReasoningPlaceholder(pending + chunk)) {
        pending += chunk;
        return;
      }
      emit(pending + chunk);
      pending = "";
      emitted = true;
    },
    sign(value) {
      if (value) signature = value;
    },
    redact(value) {
      if (value) redactedContent += value;
    },
    finish() {
      if (!pending || isOpaque()) return;
      if (pending.trim()) emit(pending);
      pending = "";
    },
    get text() {
      return text;
    },
    get signature() {
      return signature;
    },
    get redactedContent() {
      return redactedContent;
    },
    get opaque() {
      return isOpaque();
    },
  };
}

export function sentKiroReasoningEffort(
  fields: Record<string, unknown> | undefined,
): string | undefined {
  for (const key of ["reasoning", "output_config"]) {
    const holder = fields?.[key];
    if (!holder || typeof holder !== "object") continue;
    const effort = (holder as Record<string, unknown>).effort;
    if (typeof effort === "string" && effort) return effort;
  }
  return undefined;
}

export function kiroPrivateReasoningNote(input: {
  model: string;
  effort: string | undefined;
  signatureChars: number;
}): string {
  const effortText = input.effort ? ` at ${input.effort} effort` : "";
  return `Reasoning is private on Kiro for ${input.model}: the model reasoned${effortText}, but Kiro returns only an encrypted reasoning signature (${input.signatureChars.toLocaleString("en-US")} chars) and no reasoning text to display.`;
}

export function kiroReasoningResult(input: {
  reasoning: KiroReasoningAccumulator;
  provenance: ReasoningArtifactProvenance;
  hasToolCalls: boolean;
}): {
  artifacts: readonly ReasoningArtifact[];
  block: ReasoningBlock | undefined;
} {
  const { reasoning, provenance, hasToolCalls } = input;
  const position = hasToolCalls
    ? { placement: "before-tool-call" as const, toolCallIndex: 0 }
    : { placement: "assistant" as const };
  const artifacts: ReasoningArtifact[] = [];
  const displayText = reasoning.text.trim();
  const signature = reasoning.signature ? { signature: reasoning.signature } : undefined;
  if (reasoning.opaque || displayText) {
    artifacts.push(createReasoningArtifact({
      ...(signature
        ? { kind: "signed", raw: { text: reasoning.text, ...signature }, replay: KIRO_REPLAY }
        : { kind: "plaintext", raw: displayText, replay: KIRO_NO_REPLAY }),
      ...(reasoning.opaque ? {} : { displaySummary: displayText }),
      provenance,
      position: { sequence: 0, ...position },
    }));
  }
  if (reasoning.redactedContent) {
    artifacts.push(createReasoningArtifact({
      kind: "encrypted",
      raw: { redactedContent: reasoning.redactedContent },
      provenance,
      replay: KIRO_REPLAY,
      position: { sequence: artifacts.length, ...position },
    }));
  }
  const block = !reasoning.opaque && displayText
    ? { text: displayText, ...signature }
    : undefined;
  return { artifacts, block };
}

function schemaRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function schemaChild(
  schema: Record<string, unknown> | undefined,
  name: string,
): Record<string, unknown> | undefined {
  return schemaRecord(schemaRecord(schema?.properties)?.[name]);
}

function schemaStrings(schema: Record<string, unknown> | undefined): string[] {
  return Array.isArray(schema?.enum)
    ? schema.enum.filter((value): value is string => typeof value === "string")
    : [];
}

const EFFORT_PATTERN = /^\^\((?:\?:)?([\w-]+(?:\|[\w-]+)*)\)\$$/;

export function kiroEffortEnumValues(schema: unknown): string[] {
  const rec = schemaRecord(schema);
  const explicit = schemaStrings(rec);
  if (explicit.length > 0) return explicit;
  if (typeof rec?.pattern !== "string") return [];
  const match = EFFORT_PATTERN.exec(rec.pattern);
  return match?.[1] ? match[1].split("|") : [];
}

const HIGH_EFFORT_LEVELS = new Set(["xhigh", "max"]);

export function capEffortForThinkingOff(
  effort: string | undefined,
  accepted: readonly string[],
): string | undefined {
  if (!effort || !HIGH_EFFORT_LEVELS.has(effort)) return effort;
  const nonHigh = accepted.filter((level) => !HIGH_EFFORT_LEVELS.has(level));
  return nonHigh.length > 0 ? nonHigh[nonHigh.length - 1] : undefined;
}

export function kiroCatalogEfforts(schema: unknown): string[] {
  const root = schemaRecord(schema);
  const efforts = [
    ...kiroEffortEnumValues(schemaChild(schemaChild(root, "output_config"), "effort")),
    ...kiroEffortEnumValues(schemaChild(schemaChild(root, "reasoning"), "effort")),
  ];
  if (efforts.length === 0) return [];
  const thinkingTypes = schemaStrings(
    schemaChild(schemaChild(root, "thinking"), "type"),
  );
  const canDisable = thinkingTypes.includes("disabled");
  return [...new Set([...(canDisable ? ["none"] : []), ...efforts])];
}

function kiroThinkingSchema(schema: unknown): Record<string, unknown> | undefined {
  return schemaChild(schemaRecord(schema), "thinking");
}

function isToggleableThinking(types: readonly string[]): boolean {
  return types.includes("adaptive") && types.includes("disabled");
}

function kiroEffortSchema(
  schema: unknown,
): { key: "output_config" | "reasoning"; effort: Record<string, unknown> } | undefined {
  const root = schemaRecord(schema);
  for (const key of ["output_config", "reasoning"] as const) {
    const effort = schemaChild(schemaChild(root, key), "effort");
    if (effort) return { key, effort };
  }
  return undefined;
}

function kiroEffortFields(
  schema: unknown,
  requested: ReasoningEffort,
  thinkingOff: boolean,
): Record<string, unknown> {
  const target = kiroEffortSchema(schema);
  if (!target) return {};
  const accepted = kiroEffortEnumValues(target.effort);
  if (accepted.length === 0) return {};
  const base = nearestAcceptedEffort(requested === "minimal" ? "low" : requested, accepted);
  const effort = thinkingOff ? capEffortForThinkingOff(base, accepted) : base;
  return effort ? { [target.key]: { effort } } : {};
}

function kiroFixedThinkingFields(
  types: readonly string[],
  wantsThinking: boolean,
): Record<string, unknown> | undefined {
  if (!wantsThinking && types.includes("disabled")) return { thinking: { type: "disabled" } };
  if (wantsThinking && !types.includes("adaptive")) return {};
  return undefined;
}

function kiroChosenModelFields(
  schema: unknown,
  effort: ReasoningEffort,
  wantsThinking: boolean,
): Record<string, unknown> {
  const thinking = kiroThinkingSchema(schema);
  const types = schemaStrings(schemaChild(thinking, "type"));
  const toggleable = isToggleableThinking(types);
  const fixed = thinking && !toggleable
    ? kiroFixedThinkingFields(types, wantsThinking)
    : undefined;
  if (fixed) return fixed;
  const chosenType = wantsThinking ? "adaptive" : "disabled";
  const thinkingType = toggleable ? chosenType : undefined;
  return {
    ...kiroEffortFields(schema, wantsThinking ? effort : "none", thinkingType === "disabled"),
    ...(thinkingType ? { thinking: { type: thinkingType } } : {}),
  };
}

function kiroPublishedEffort(schema: unknown): ReasoningEffort | undefined {
  const published = kiroEffortSchema(schema)?.effort.default;
  return typeof published === "string" ? published as ReasoningEffort : undefined;
}

function kiroDefaultModelFields(schema: unknown): Record<string, unknown> {
  const type = schemaChild(kiroThinkingSchema(schema), "type");
  const toggleable = isToggleableThinking(schemaStrings(type));
  const thinkingType = type?.default === "disabled" ? "disabled" : "adaptive";
  const effort = kiroPublishedEffort(schema) ??
    kiroEffortEnumValues(kiroEffortSchema(schema)?.effort)[0];
  const off = toggleable && thinkingType === "disabled";
  return {
    ...(effort ? kiroEffortFields(schema, effort as ReasoningEffort, off) : {}),
    ...(toggleable ? { thinking: { type: thinkingType } } : {}),
  };
}

export function kiroAdditionalModelFields(
  thinking: CompletionRequest["thinking"],
  schema: unknown,
  wantsThinking: boolean,
): Record<string, unknown> | undefined {
  const fields = !wantsThinking && !thinking
    ? kiroDefaultModelFields(schema)
    : kiroChosenModelFields(
        schema,
        thinking?.effort ?? kiroPublishedEffort(schema) ?? "high",
        wantsThinking,
      );
  return Object.keys(fields).length > 0 ? fields : undefined;
}
