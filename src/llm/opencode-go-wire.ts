import type { CompletionRequest, ReasoningPreference } from "../types.js";
import { anthropicMaxTokens, anthropicSystemBlocks } from "./anthropic.js";
import {
  anthropicToolBodyFields,
  toAnthropicToolMessages,
} from "./adapters/anthropic-tools.js";
import { cacheAffinityKey, sessionCacheAffinityKey } from "./cache-affinity.js";
import type { CatalogFacts } from "./catalog-facts.js";
import {
  opencodeGoApiBase,
  opencodeGoHeaders,
  type OpenCodeGoConnection,
} from "./opencode-go-catalog.js";
import {
  opencodeGoBudgetTokens,
  opencodeGoClampEffort,
  opencodeGoReasoningFacts,
  opencodeGoReasoningWanted,
} from "./opencode-go-profile.js";
import { compileRequestPlan } from "./request-plan.js";
import type { ResponsesDialectConfig } from "./responses-config.js";
import { resolveSampling } from "./sampling.js";
import { currentSessionAffinity } from "./session-affinity.js";
import { META_STREAM_TERMINAL } from "./stream-terminal.js";
import { firstSystemPrompt } from "./system-messages.js";
import { imageCapableMessages } from "./wire/capability-errors.js";

export function opencodeGoResponsesReasoning(
  reasoning: ReasoningPreference | undefined,
  model: string,
  facts?: CatalogFacts,
): Record<string, unknown> | undefined {
  const published = opencodeGoReasoningFacts(model, facts);
  if (!published || published.supported === false) return undefined;
  const accepted = Array.isArray(published.supportedEfforts) ? published.supportedEfforts : [];
  if (accepted.length === 0) return undefined;
  if (!opencodeGoReasoningWanted(reasoning)) {
    return accepted.includes("none") ? { effort: "none", summary: "auto" } : undefined;
  }
  return {
    effort: opencodeGoClampEffort(model, reasoning?.effort ?? "medium", facts),
    summary: "auto",
  };
}

export function opencodeGoResponsesConfig(
  connection: OpenCodeGoConnection,
  model: string,
  facts?: CatalogFacts,
): ResponsesDialectConfig {
  const compatible = facts?.apiSdk?.includes("openai-compatible") === true;
  return {
    baseUrl: opencodeGoApiBase(connection, "responses", facts),
    providerId: "opencode-go",
    displayName: "OpenCode Go",
    artifactDialect: "openai-compatible",
    terminalPolicy: META_STREAM_TERMINAL,
    finishOnTerminalEvent: true,
    redirect: "error",
    forwardSessionAffinity: false,
    reasoningContent: true,
    systemRole: "developer",
    ...(compatible
      ? {
          omitSampling: true,
          omitParallelToolCalls: true,
          instructionsField: "instructions" as const,
        }
      : {}),
    buildHeaders: (_auth, accept) => ({
      "content-type": "application/json",
      accept,
      ...opencodeGoHeaders(connection.apiKey),
    }),
    reasoningPayload: (reasoning) => opencodeGoResponsesReasoning(reasoning, model, facts),
    bodyExtras: ({ messages }) => {
      const session = currentSessionAffinity();
      return {
        store: false,
        include: ["reasoning.encrypted_content"],
        prompt_cache_key: session
          ? sessionCacheAffinityKey(session)
          : cacheAffinityKey("opencode-go", model, messages),
      };
    },
  };
}

export interface OpenCodeGoAnthropicThinking {
  readonly thinking?: Record<string, unknown> | undefined;
  readonly outputConfig?: Record<string, unknown> | undefined;
}

export function opencodeGoAnthropicThinking(
  reasoning: ReasoningPreference | undefined,
  model: string,
  facts?: CatalogFacts,
): OpenCodeGoAnthropicThinking {
  const published = opencodeGoReasoningFacts(model, facts);
  if (!published || published.supported === false) return {};
  const efforts = Array.isArray(published.supportedEfforts) ? published.supportedEfforts : [];
  const hasEfforts = efforts.length > 0;
  const toggle = published.toggle === true || efforts.includes("none");
  const wants = opencodeGoReasoningWanted(reasoning);
  if (hasEfforts) {
    if (wants) {
      return {
        thinking: { type: "adaptive", display: "summarized" },
        outputConfig: {
          effort: opencodeGoClampEffort(model, reasoning?.effort ?? "medium", facts),
        },
      };
    }
    return toggle ? { thinking: { type: "disabled" } } : {};
  }
  if (published.budget) {
    if (wants) {
      return {
        thinking: {
          type: "enabled",
          budget_tokens: opencodeGoBudgetTokens(reasoning, facts, model),
        },
      };
    }
    return toggle ? { thinking: { type: "disabled" } } : {};
  }
  if (toggle) {
    return wants
      ? { thinking: { type: "adaptive", display: "summarized" } }
      : { thinking: { type: "disabled" } };
  }
  return {};
}

export function buildOpenCodeGoAnthropicBody(
  request: CompletionRequest,
  stream: boolean,
  endpoint: string,
): string {
  const model = request.model ?? "";
  const plan = compileRequestPlan({
    provider: "opencode-go",
    model,
    messages: request.messages,
    stream,
    endpoint,
    reasoning: request.thinking,
    tools: request.tools,
    toolChoice: request.toolChoice,
    temperature: request.temperature,
    maxTokens: request.maxTokens,
  });
  const system = anthropicSystemBlocks(firstSystemPrompt(request.messages));
  const toolFields = anthropicToolBodyFields({
    tools: plan.tools.definitions.length ? [...plan.tools.definitions] : undefined,
    toolChoice: plan.tools.choice,
  });
  const toolList = Array.isArray(toolFields.tools) ? toolFields.tools : undefined;
  if (toolList && toolList.length > 0) {
    toolFields.tools = toolList.map((tool, index) =>
      index === toolList.length - 1 && tool && typeof tool === "object"
        ? { ...(tool as Record<string, unknown>), cache_control: { type: "ephemeral" } }
        : tool,
    );
  }
  const systemHasBreakpoint =
    Array.isArray(system) &&
    system.some(
      (block) =>
        typeof block === "object" &&
        block !== null &&
        "cache_control" in block,
    );
  const maxConversationBreakpoints = Math.max(
    0,
    4 - (toolList?.length ? 1 : 0) - (systemHasBreakpoint ? 1 : 0),
  );
  const messages = toAnthropicToolMessages(
    imageCapableMessages("opencode-go", model, [...plan.timeline.messages]),
    {
      target: plan.replay.target,
      observe: request.onReasoningArtifactReplayDecision,
      cacheConversation: true,
      maxBreakpoints: maxConversationBreakpoints,
    },
  );
  const { thinking, outputConfig } = opencodeGoAnthropicThinking(
    plan.controls.reasoning,
    model,
  );
  const maxTokens = anthropicMaxTokens(plan.controls.requestedMaxTokens, thinking);
  const temperature = thinking
    ? undefined
    : resolveSampling({
        provider: "opencode-go",
        model,
        reasoningEnabled: Boolean(plan.controls.reasoning?.enabled),
        requestedTemperature: plan.controls.temperature,
      }).temperature;
  return JSON.stringify({
    model,
    system,
    messages,
    max_tokens: maxTokens,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(stream ? { stream: true } : {}),
    ...(thinking ? { thinking } : {}),
    ...(outputConfig ? { output_config: outputConfig } : {}),
    ...toolFields,
  });
}

export function opencodeGoGeminiThinkingConfig(
  reasoning: ReasoningPreference | undefined,
  model: string,
  facts?: CatalogFacts,
): Record<string, unknown> | undefined {
  const published = opencodeGoReasoningFacts(model, facts);
  if (!published || published.supported === false) return undefined;
  const efforts = Array.isArray(published.supportedEfforts) ? published.supportedEfforts : [];
  const hasEfforts = efforts.length > 0;
  const toggle = published.toggle === true || efforts.includes("none");
  const wants = opencodeGoReasoningWanted(reasoning);
  if (hasEfforts) {
    if (!wants) return toggle ? { includeThoughts: false, thinkingBudget: 0 } : undefined;
    return {
      includeThoughts: true,
      thinkingLevel: opencodeGoClampEffort(model, reasoning?.effort ?? "medium", facts),
    };
  }
  if (published.budget) {
    if (!wants) return toggle ? { includeThoughts: false, thinkingBudget: 0 } : undefined;
    return {
      includeThoughts: true,
      thinkingBudget: opencodeGoBudgetTokens(reasoning, facts, model),
    };
  }
  if (toggle) {
    return wants
      ? { includeThoughts: true, thinkingBudget: -1 }
      : { includeThoughts: false, thinkingBudget: 0 };
  }
  return undefined;
}
