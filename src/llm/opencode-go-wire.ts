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
import { compileRequestPlan, type RequestPlanV1 } from "./request-plan.js";
import type { ResponsesDialectConfig } from "./responses-config.js";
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

function cachedAnthropicTools({ definitions, choice }: RequestPlanV1["tools"]) {
  const fields = anthropicToolBodyFields({ tools: [...definitions], toolChoice: choice });
  const tools = fields.tools;
  if (!Array.isArray(tools) || !tools.length) return fields;
  const last = tools[tools.length - 1];
  tools[tools.length - 1] = { ...last, cache_control: { type: "ephemeral" } };
  return fields;
}

function anthropicOutput(plan: RequestPlanV1, model: string) {
  const { thinking, outputConfig } = opencodeGoAnthropicThinking(plan.controls.reasoning, model);
  const requested = anthropicMaxTokens(plan.controls.requestedMaxTokens, thinking);
  const maxTokens = Math.min(requested, plan.policy.limits.outputTokens ?? requested);
  if (typeof thinking?.budget_tokens === "number") {
    const available = maxTokens - 1_024;
    const min = opencodeGoReasoningFacts(model)?.budget?.min ?? 1_024;
    if (available < min) return { max_tokens: maxTokens };
    return {
      max_tokens: maxTokens,
      thinking: { ...thinking, budget_tokens: Math.min(thinking.budget_tokens, available) },
    };
  }
  return {
    max_tokens: maxTokens,
    temperature: thinking ? undefined : plan.controls.temperature,
    thinking,
    output_config: outputConfig,
  };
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
  const toolFields = cachedAnthropicTools(plan.tools);
  const systemCached = Array.isArray(system) && system.some((block) => "cache_control" in block);
  const messages = toAnthropicToolMessages(
    imageCapableMessages("opencode-go", model, [...plan.timeline.messages]),
    {
      target: plan.replay.target,
      observe: request.onReasoningArtifactReplayDecision,
      cacheConversation: true,
      maxBreakpoints: 4 - (toolFields.tools ? 1 : 0) - (systemCached ? 1 : 0),
    },
  );
  return JSON.stringify({
    model,
    system,
    messages,
    ...anthropicOutput(plan, model),
    ...(stream ? { stream: true } : {}),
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
