import type { ReasoningPreference } from "../types.js";
import {
  catalogEffortList,
  type CatalogFacts,
  type CatalogReasoningFacts,
} from "./catalog-facts.js";
import { modelCatalogFacts } from "./capabilities.js";
import {
  OPENCODE_GO_BASE_URL_ENV,
  OPENCODE_GO_ENV,
  opencodeGoWireApi,
} from "./opencode-go-catalog.js";
import {
  CHAT_COMPLETIONS_TERMINAL_PROOFS,
  type ProfileEvidence,
  type ProfileReplayScope,
  type ProviderProfileLayer,
  type ReasoningControlSpec,
  type ReasoningOutputShape,
  type WireApi,
} from "./provider-profile.js";
import {
  effortReasoningBudgetTokens,
  nearestAcceptedEffort,
} from "./reasoning-controls.js";

const CATALOG_EVIDENCE: ProfileEvidence = { source: "catalog", confidence: "high" };
const BUILTIN_EVIDENCE: ProfileEvidence = {
  source: "builtin",
  confidence: "high",
  detail: "opencode-go",
};

interface ReasoningShape {
  readonly supported: boolean;
  readonly hasEfforts: boolean;
  readonly toggle: boolean;
  readonly hasBudget: boolean;
  readonly evidence: ProfileEvidence;
}

function reasoningShape(facts: CatalogFacts | undefined): ReasoningShape {
  const reasoning = facts?.reasoning;
  const efforts = catalogEffortList(reasoning?.supportedEfforts) ?? [];
  return {
    supported: reasoning !== undefined && reasoning.supported !== false,
    hasEfforts: efforts.length > 0,
    toggle: reasoning?.toggle === true || efforts.includes("none"),
    hasBudget: reasoning?.budget !== undefined,
    evidence: facts ? CATALOG_EVIDENCE : BUILTIN_EVIDENCE,
  };
}

function reasoningControl(
  wire: WireApi,
  shape: ReasoningShape,
): ReasoningControlSpec {
  if (!shape.supported) {
    return { dialect: "none", status: "unsupported", evidence: shape.evidence };
  }
  switch (wire) {
    case "chat-completions":
      return shape.hasEfforts
        ? { dialect: "openai-effort", status: "supported", evidence: shape.evidence }
        : { dialect: "none", status: "unsupported", evidence: shape.evidence };
    case "responses":
      return shape.hasEfforts
        ? { dialect: "openai-nested-reasoning", status: "supported", evidence: shape.evidence }
        : { dialect: "none", status: "unsupported", evidence: shape.evidence };
    case "anthropic-messages":
      return shape.hasEfforts || shape.hasBudget || shape.toggle
        ? { dialect: "anthropic-thinking", status: "supported", evidence: shape.evidence }
        : { dialect: "none", status: "unsupported", evidence: shape.evidence };
    case "gemini-generate-content":
      return shape.hasEfforts || shape.hasBudget || shape.toggle
        ? { dialect: "gemini-thinking-config", status: "supported", evidence: shape.evidence }
        : { dialect: "none", status: "unsupported", evidence: shape.evidence };
    default:
      return { dialect: "none", status: "unsupported", evidence: shape.evidence };
  }
}

function outputShapesFor(wire: WireApi): readonly ReasoningOutputShape[] {
  switch (wire) {
    case "chat-completions":
      return ["reasoning-content", "reasoning-field", "structured-details"];
    case "responses":
      return ["encrypted-reasoning-items", "reasoning-content"];
    case "anthropic-messages":
      return ["signed-thinking-block"];
    case "gemini-generate-content":
      return ["thought-signature"];
    default:
      return [];
  }
}

function replayScopeFor(wire: WireApi): ProfileReplayScope {
  switch (wire) {
    case "chat-completions":
    case "responses":
      return "all-history";
    case "anthropic-messages":
    case "gemini-generate-content":
      return "tool-turn";
    default:
      return "none";
  }
}

function finalTurnPreservationFor(
  wire: WireApi,
): "required" | "supported" | "unsupported" {
  switch (wire) {
    case "chat-completions":
      return "required";
    case "responses":
    case "gemini-generate-content":
      return "supported";
    default:
      return "unsupported";
  }
}

function transportFor(wire: WireApi): ProviderProfileLayer["transport"] {
  return {
    authType: "bearer",
    keyEnv: OPENCODE_GO_ENV,
    baseUrlEnv: OPENCODE_GO_BASE_URL_ENV,
    systemPolicy:
      wire === "anthropic-messages" || wire === "gemini-generate-content"
        ? "provider-system-field"
        : wire === "responses"
          ? "developer-fallback"
          : "single-leading",
  };
}

function capabilitiesFor(
  facts: CatalogFacts | undefined,
  wire: WireApi,
): ProviderProfileLayer["capabilities"] {
  return {
    tools: facts?.tools === false ? "unsupported" : "supported",
    images:
      facts?.vision === true
        ? "supported"
        : facts?.vision === false
          ? "unsupported"
          : "unknown",
    structuredOutput: "supported",
    streamOptions: wire === "chat-completions" ? "supported" : "unsupported",
  };
}

function cacheFor(wire: WireApi): ProviderProfileLayer["cache"] {
  switch (wire) {
    case "responses":
      return {
        kind: "automatic-prefix",
        cacheAffectingFields: ["input", "tools", "reasoning.effort", "prompt_cache_key"],
      };
    case "anthropic-messages":
      return {
        kind: "explicit-breakpoint",
        cacheAffectingFields: ["system", "messages", "tools", "cache_control"],
      };
    case "gemini-generate-content":
      return {
        kind: "automatic-prefix",
        cacheAffectingFields: ["systemInstruction", "contents", "tools"],
      };
    default:
      return {
        kind: "automatic-prefix",
        cacheAffectingFields: ["messages", "tools", "tool_choice", "reasoning_effort"],
      };
  }
}

function usageFor(wire: WireApi): ProviderProfileLayer["usage"] {
  switch (wire) {
    case "responses":
      return {
        cachedInput: ["usage.input_tokens_details.cached_tokens"],
        reasoningOutput: ["usage.output_tokens_details.reasoning_tokens"],
      };
    case "anthropic-messages":
      return {
        cachedInput: ["usage.cache_read_input_tokens"],
        cacheWrite: ["usage.cache_creation_input_tokens"],
      };
    case "gemini-generate-content":
      return {
        cachedInput: ["usageMetadata.cachedContentTokenCount"],
        reasoningOutput: ["usageMetadata.thoughtsTokenCount"],
      };
    default:
      return {
        cachedInput: [
          "usage.prompt_tokens_details.cached_tokens",
          "usage.prompt_cache_hit_tokens",
          "usage.input_tokens_details.cached_tokens",
        ],
        reasoningOutput: [
          "usage.completion_tokens_details.reasoning_tokens",
          "usage.output_tokens_details.reasoning_tokens",
        ],
      };
  }
}

function terminalFor(wire: WireApi): ProviderProfileLayer["terminal"] {
  switch (wire) {
    case "responses":
      return {
        proofs: ["response-completed", "response-incomplete"],
        naturalEofAccepted: false,
      };
    case "anthropic-messages":
      return { proofs: ["message-stop"], naturalEofAccepted: false };
    case "gemini-generate-content":
      return { proofs: ["finish-reason"], naturalEofAccepted: false };
    default:
      return {
        proofs: CHAT_COMPLETIONS_TERMINAL_PROOFS,
        naturalEofAccepted: false,
      };
  }
}

export function opencodeGoModelLayer(
  model: string,
  facts?: CatalogFacts,
): ProviderProfileLayer {
  const wire = facts?.wireApi ?? opencodeGoWireApi(model);
  const shape = reasoningShape(facts);
  const efforts = catalogEffortList(facts?.reasoning?.supportedEfforts) ?? [];
  const evidence = shape.evidence;
  const reasoning: NonNullable<ProviderProfileLayer["reasoning"]> = shape.supported
    ? {
        generation: "optional",
        generationEvidence: evidence,
        control: reasoningControl(wire, shape),
        acceptedEfforts: efforts,
        disable: "supported",
        disableForm: efforts.includes("none") ? "effort-none" : "omit-control",
        outputShapes: outputShapesFor(wire),
        replayScope: replayScopeFor(wire),
        finalTurnPreservation: finalTurnPreservationFor(wire),
        ...(facts?.reasoning?.defaultEffort
          ? { defaultEffort: facts.reasoning.defaultEffort }
          : {}),
        ...(wire === "chat-completions" && shape.hasEfforts
          ? { minOutputTokens: 16_000 }
          : {}),
      }
    : {
        generation: "none",
        generationEvidence: evidence,
        control: { dialect: "none", status: "unsupported", evidence },
        acceptedEfforts: [],
        disable: "unsupported",
        disableForm: "none-documented",
        outputShapes: [],
        replayScope: "none",
        finalTurnPreservation: "unsupported",
      };
  return {
    evidence,
    transport: transportFor(wire),
    capabilities: capabilitiesFor(facts, wire),
    reasoning,
    cache: cacheFor(wire),
    usage: usageFor(wire),
    terminal: terminalFor(wire),
  };
}

export function opencodeGoReasoningFacts(
  model: string,
  facts?: CatalogFacts,
): CatalogReasoningFacts | undefined {
  return facts?.reasoning ?? modelCatalogFacts("opencode-go", model)?.reasoning;
}

export function opencodeGoAcceptedEfforts(
  model: string,
  facts?: CatalogFacts,
): readonly string[] {
  return catalogEffortList(opencodeGoReasoningFacts(model, facts)?.supportedEfforts) ?? [];
}

export function opencodeGoClampEffort(
  model: string,
  effort: string,
  facts?: CatalogFacts,
): string {
  const accepted = opencodeGoAcceptedEfforts(model, facts);
  if (accepted.length === 0) return effort;
  return nearestAcceptedEffort(effort as ReasoningPreference["effort"], accepted) ?? effort;
}

export function opencodeGoReasoningWanted(
  reasoning: ReasoningPreference | undefined,
): boolean {
  return Boolean(reasoning?.enabled) && reasoning?.effort !== "none";
}

export function opencodeGoBudgetTokens(
  reasoning: ReasoningPreference | undefined,
  facts?: CatalogFacts,
  model?: string,
): number {
  const budget = model ? opencodeGoReasoningFacts(model, facts)?.budget : facts?.reasoning?.budget;
  const requested = effortReasoningBudgetTokens(reasoning?.effort ?? "high");
  return Math.max(1, Math.min(requested, budget?.max ?? 32_000, 32_000));
}

export function opencodeGoReasoningAlwaysOn(model: string): boolean {
  const facts = modelCatalogFacts("opencode-go", model)?.reasoning;
  if (!facts || facts.supported === false) return false;
  const efforts = catalogEffortList(facts.supportedEfforts) ?? [];
  if (facts.toggle === true || efforts.includes("none")) return false;
  return efforts.length > 0 || facts.budget !== undefined;
}
