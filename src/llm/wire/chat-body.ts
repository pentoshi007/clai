import { usesLiveCatalog } from "../custom-profile-resolver.js";
import type {
  ChatMessage,
  ProviderId,
  ReasoningArtifactReplayObserver,
  ReasoningArtifactReplayTarget,
  ReasoningEffort,
  ReasoningPreference,
  ToolChoice,
  ToolDefinition,
} from "../../types.js";
import {
  openAiToolBodyFields,
  toOpenAiToolMessages,
} from "../adapters/openai-tools.js";
import { isTextOnlyModel } from "../tool-protocol.js";
import { cacheAffinityKey, sessionCacheAffinityKey } from "../cache-affinity.js";
import { cachePolicyFields } from "../cache-policy-fields.js";
import { currentSessionAffinity } from "../session-affinity.js";
import {
  isReasoningUnsupported,
  modelSupportsThinking,
  modelCatalogFacts,
  catalogAdvertisedEfforts,
} from "../capabilities.js";
import { nearestAcceptedEffort } from "../reasoning-controls.js";
import { modelMaxOutputTokens } from "../context-windows.js";
import {
  reasoningArtifactText,
  reasoningArtifactsForMessage,
  selectReasoningArtifactsForReplay,
} from "../reasoning-artifacts.js";
import type { RequestPlanV1 } from "../request-plan.js";
import { resolveSampling } from "../sampling.js";
import { singleLeadingSystemMessages } from "../system-messages.js";
import { freebuffMessages } from "../freebuff-wire.js";
import { toMistralMessages } from "../adapters/mistral-messages.js";
import { stripImagesFromMessages } from "./capability-errors.js";
import {
  buildReasoningPayload,
  ReasoningControlContext,
  ReasoningStyle,
} from "./reasoning-payload.js";

type OpenAiContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail: "high" } };

export function toOpenAiMessages(
  messages: ChatMessage[],
  supportsVision = true,
  replay?: {
    target: ReasoningArtifactReplayTarget;
    observe?: ReasoningArtifactReplayObserver | undefined;
    forceScope?: boolean | undefined;
    portableToolHistory?: ReadonlySet<ChatMessage> | undefined;
  },
): Array<Record<string, unknown>> {
  const wireMessages = supportsVision
    ? messages
    : stripImagesFromMessages(messages);
  const portableToolHistory = replay?.portableToolHistory
    ? new Set(
        wireMessages.filter((message, index) =>
          replay.portableToolHistory!.has(messages[index]!),
        ),
      )
    : undefined;
  return toOpenAiToolMessages(
    wireMessages,
    (message) => {
      if (supportsVision && message.images && message.images.length > 0) {
        const parts: OpenAiContentPart[] = [];
        if (message.content)
          parts.push({ type: "text", text: message.content });
        for (const img of message.images) {
          parts.push({
            type: "image_url",
            image_url: {
              url: `data:${img.mediaType};base64,${img.dataBase64}`,
              detail: "high",
            },
          });
        }
        return parts;
      }
      return message.content;
    },
    replay
      ? {
          ...replay,
          ...(portableToolHistory ? { portableToolHistory } : {}),
        }
      : undefined,
  ) as Array<Record<string, unknown>>;
}

const protectedBodyExtraKeys = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "model",
  "messages",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "reasoning",
  "reasoning_effort",
  "thinking",
]);

function safeBodyExtras(
  extras: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (!extras) return {};
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extras)) {
    if (protectedBodyExtraKeys.has(key)) {
      throw new Error(`Chat body extra cannot override protected field "${key}".`);
    }
    safe[key] = value;
  }
  return safe;
}

export type EphemeralCacheBreakpointMode = boolean | "content-block";

function isCacheableContentPart(part: unknown): part is Record<string, unknown> {
  return part !== null && typeof part === "object" && !Array.isArray(part) &&
    !("text" in part && typeof part.text === "string" && !part.text.trim());
}

function hasCacheableContent(message: Record<string, unknown>): boolean {
  const content = message.content;
  return typeof content === "string"
    ? Boolean(content.trim())
    : Array.isArray(content) && content.some(isCacheableContentPart);
}

function addEphemeralBreakpoint(
  message: Record<string, unknown>,
  mode: EphemeralCacheBreakpointMode,
): void {
  const content = message.content;
  if (typeof content === "string") {
    if (!content.trim()) return;
    if (mode === "content-block") {
      message.content = [
        { type: "text", text: content, cache_control: { type: "ephemeral" } },
      ];
    } else {
      message.cache_control = { type: "ephemeral" };
    }
    return;
  }
  if (!Array.isArray(content)) return;
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const part = content[index];
    if (!isCacheableContentPart(part)) continue;
    content[index] = {
      ...part,
      cache_control: { type: "ephemeral" },
    };
    return;
  }
}

export function applyOpenAiEphemeralCacheBreakpoints(
  messages: Array<Record<string, unknown>>,
  mode: EphemeralCacheBreakpointMode = true,
): void {
  const lastIndexForRole = (role: string): number => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.role === role) return index;
    }
    return -1;
  };
  const beforeLast = (role: string): number => {
    const index = lastIndexForRole(role);
    return index > 0 ? index - 1 : -1;
  };
  const indexes = new Set([
    lastIndexForRole("system"),
    beforeLast("assistant"),
    beforeLast("user"),
    messages.length - 1,
  ].map((index) => {
    while (index >= 0 && !hasCacheableContent(messages[index]!)) index -= 1;
    return index;
  }));
  for (const index of [...indexes].sort((a, b) => a - b)) {
    if (index >= 0) addEphemeralBreakpoint(messages[index]!, mode);
  }
}

export function isOpenAiReasoningModel(model: string): boolean {
  const m = model.toLowerCase();
  return (
    /(?:^|\/)gpt-[56](?:\.|-|$)/.test(m) ||
    /(?:^|\/)o[134](?:\.|-|$)/.test(m) ||
    /muse-spark/.test(m)
  );
}

export interface ChatCompletionsBodyOptions {
  model: string;
  providerId?: ProviderId | undefined;
  messages: ChatMessage[];
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  stream: boolean;
  includeStreamUsage?: boolean | undefined;
  reasoning?: ReasoningPreference | undefined;
  reasoningStyle?: ReasoningStyle | undefined;
  supportsVision?: boolean | undefined;
  tools?: ToolDefinition[] | undefined;
  toolChoice?: ToolChoice | undefined;
  parallelToolCalls?: boolean | undefined;
  replayTarget?: ReasoningArtifactReplayTarget | undefined;
  reasoningArtifactReplayObserver?: ReasoningArtifactReplayObserver | undefined;
  forceReasoningReplay?: boolean | undefined;
  portableToolHistory?: ReadonlySet<ChatMessage> | undefined;
  control?: ReasoningControlContext | undefined;
  outputTokenLimit?: number | undefined;
  cacheFields?: Record<string, string> | undefined;
  bodyExtras?: Readonly<Record<string, unknown>> | undefined;
  ephemeralCacheBreakpoints?: EphemeralCacheBreakpointMode | undefined;
  resolvedSampling?:
    | {
        readonly temperature?: number | undefined;
        readonly topP?: number | undefined;
      }
    | undefined;
}

const DEFAULT_REASONING_OUTPUT_FLOOR = 16_384;

const PROMPT_CACHE_KEY_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>([
  "openai",
  "mistral",
  "tokenrouter",
  "explabs",
  "river",
  "hinoki",
  "unaligned",
  "respan",
]);

const AFFINITY_KEY_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>([
  ...PROMPT_CACHE_KEY_PROVIDERS,
  "openrouter",
  "fireworks",
  "merge-gateway",
  "cline",
]);

function providerIn(
  providers: ReadonlySet<ProviderId>,
  provider: ProviderId | undefined,
): provider is ProviderId {
  return provider !== undefined && providers.has(provider);
}

function outputBudgetWithReasoning(
  requested: number,
  options: ChatCompletionsBodyOptions,
): number {
  const floor =
    options.control?.profile.reasoning.minOutputTokens ??
    DEFAULT_REASONING_OUTPUT_FLOOR;
  const ceiling = modelMaxOutputTokens(
    options.providerId,
    options.model,
    options.outputTokenLimit,
  );
  const floored = Math.max(requested, floor);
  return ceiling !== undefined ? Math.min(floored, ceiling) : floored;
}

function emitChatCompletionsBody(options: ChatCompletionsBodyOptions): string {
  const control = options.control;
  const capabilityDeniesThinking =
    control === undefined &&
    options.providerId !== undefined &&
    Boolean(options.reasoning?.enabled) &&
    !modelSupportsThinking(options.providerId, options.model);
  const legacyControlDenied =
    control === undefined &&
    options.providerId !== undefined &&
    isReasoningUnsupported(options.providerId, options.model);
  const reasoning: Record<string, unknown> =
    legacyControlDenied ||
    capabilityDeniesThinking ||
    control?.suppressed === true
      ? {}
      : buildReasoningPayload(
          options.reasoning,
          options.reasoningStyle ?? "none",
          options.model,
          options.providerId,
          control,
        );
  if (options.providerId === "cline") {
    const supported = modelCatalogFacts("cline", options.model)?.reasoning;
    if (supported?.supported !== undefined && !supported.supportedEfforts?.length) {
      delete reasoning.reasoning_effort;
      const nested = reasoning.reasoning as Record<string, unknown> | undefined;
      if (nested) delete nested.effort;
    }
  }
  if (options.providerId === "free") {
    const nested = reasoning.reasoning as Record<string, unknown> | undefined;
    if (/mimo/i.test(options.model)) {
      delete reasoning.reasoning_effort;
      if (nested) delete nested.effort;
    } else {
      const accepted = catalogAdvertisedEfforts("free", options.model);
      if (accepted?.length) {
        const clampEffort = (value: unknown): unknown =>
          typeof value === "string"
            ? nearestAcceptedEffort(value as ReasoningEffort, accepted) ?? value
            : value;
        reasoning.reasoning_effort = clampEffort(reasoning.reasoning_effort);
        if (nested) nested.effort = clampEffort(nested.effort);
      }
    }
  }

  const reasoningOn = Boolean(options.reasoning?.enabled);
  const isMinimaxM3 = /minimax-m3/i.test(options.model);
  const defaultMaxTokens = isMinimaxM3 ? 8_192 : reasoningOn ? 8_192 : 4_096;
  const sampling = options.resolvedSampling ?? {
    ...resolveSampling({
      model: options.model,
      reasoningEnabled: reasoningOn,
      requestedTemperature: options.temperature,
    }),
  };
  const reasoningModel = options.providerId !== "sarvam" && isOpenAiReasoningModel(options.model);
  const emitTemperature =
    sampling.temperature !== undefined &&
    (options.resolvedSampling !== undefined || !reasoningModel);
  const claudeThinking =
    reasoningOn &&
    options.reasoningStyle === "agentrouter" &&
    /claude/i.test(options.model);
  const requestedMaxTokens = options.maxTokens ?? defaultMaxTokens;
  const claudeFloored = claudeThinking
    ? Math.max(requestedMaxTokens, 32_000)
    : requestedMaxTokens;
  const effectiveMaxTokens = options.providerId === "sarvam" || (options.providerId && usesLiveCatalog(options.providerId))
    ? Math.min(requestedMaxTokens, options.outputTokenLimit ?? requestedMaxTokens)
    : reasoningOn
      ? outputBudgetWithReasoning(claudeFloored, options)
      : claudeFloored;
  const affinitySession = currentSessionAffinity();
  const affinityKey =
    providerIn(AFFINITY_KEY_PROVIDERS, options.providerId)
      ? affinitySession
        ? sessionCacheAffinityKey(affinitySession)
        : cacheAffinityKey(options.providerId, options.model, options.messages)
      : undefined;
  const rawMessages = toOpenAiMessages(
    singleLeadingSystemMessages(options.messages),
    options.supportsVision,
    options.replayTarget
      ? {
          target: options.replayTarget,
          observe: options.reasoningArtifactReplayObserver,
          ...(options.forceReasoningReplay ? { forceScope: true } : {}),
          ...(options.portableToolHistory
            ? { portableToolHistory: options.portableToolHistory }
            : {}),
        }
      : undefined,
  );
  if (options.providerId === "freebuff") {
    return JSON.stringify({
      ...safeBodyExtras(options.bodyExtras),
      model: options.model,
      messages: freebuffMessages(rawMessages),
      ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...reasoning,
      ...openAiToolBodyFields({
        tools: options.tools,
        toolChoice: options.toolChoice,
        parallelToolCalls: options.parallelToolCalls,
      }),
      ...(options.stream ? { stream: true } : {}),
    });
  }
  if (options.ephemeralCacheBreakpoints) {
    applyOpenAiEphemeralCacheBreakpoints(
      rawMessages,
      options.ephemeralCacheBreakpoints,
    );
  }
  const acceptsTools =
    !((options.providerId === "mistral" || options.providerId === "river" || options.providerId === "hinoki" || options.providerId === "sarvam" || options.providerId === "opencode-go") &&
      modelCatalogFacts(options.providerId, options.model)?.tools === false) &&
    !(options.providerId === "openrouter" &&
      options.control?.profile.capabilities.acceptedParameters !== undefined &&
      !options.control.profile.capabilities.acceptedParameters.includes("tools"));
  const body: Record<string, unknown> = {
    ...safeBodyExtras(options.bodyExtras),
    ...options.cacheFields,
    model: options.model,
    messages: options.providerId === "mistral"
      ? toMistralMessages(rawMessages)
      : rawMessages,
    stream: options.stream,
    ...(options.providerId === "cline" && /claude|anthropic|qwen/i.test(options.model)
      ? { cache_control: { type: "ephemeral" } }
      : {}),
    ...(options.providerId === "openrouter" && /(?:^|\/)(?:anthropic\/|claude)/i.test(options.model)
      ? { cache_control: { type: "ephemeral", ttl: "1h" } }
      : {}),
    ...((options.providerId === "openrouter" ||
      options.providerId === "merge-gateway" ||
      options.providerId === "cline") &&
    affinityKey
      ? { session_id: affinityKey }
      : {}),
    ...(providerIn(PROMPT_CACHE_KEY_PROVIDERS, options.providerId) &&
    affinityKey
      ? { prompt_cache_key: affinityKey }
      : {}),
    ...(options.providerId === "fireworks"
      ? {
          perf_metrics_in_response: true,
          ...(affinityKey
            ? {
                prompt_cache_key: affinityKey,
                prompt_cache_isolation_key: affinityKey,
              }
            : {}),
        }
      : {}),
    ...(options.providerId === "copilot" && options.maxTokens === undefined
      ? {}
      : reasoningModel
        ? { max_completion_tokens: effectiveMaxTokens }
        : { max_tokens: effectiveMaxTokens }),
    ...(emitTemperature ? { temperature: sampling.temperature } : {}),
    ...reasoning,
    ...(acceptsTools ? openAiToolBodyFields({
          tools: options.tools,
          toolChoice: options.toolChoice,
          parallelToolCalls: options.parallelToolCalls,
        }) : {}),
    ...((options.providerId === "mistral" || options.providerId === "hinoki") && acceptsTools &&
      options.tools?.length && options.parallelToolCalls !== undefined
      ? { parallel_tool_calls: options.parallelToolCalls }
      : {}),
  };
  if (emitTemperature && sampling.topP !== undefined) {
    body.top_p = sampling.topP;
  }
  if (options.stream && options.includeStreamUsage !== false && options.providerId !== "mistral") {
    body.stream_options = { include_usage: true };
  }
  return JSON.stringify(body);
}

export function buildChatBody(options: ChatCompletionsBodyOptions): string {
  return emitChatCompletionsBody(options);
}

function portableToolHistory(
  plan: RequestPlanV1,
  forceReasoningReplay: boolean,
): ReadonlySet<ChatMessage> | undefined {
  const portable = new Set<ChatMessage>();
  for (const [index, message] of plan.timeline.messages.entries()) {
    if (message.role !== "assistant" || !message.toolCalls?.length) continue;
    const decisions = plan.replay.decisions.filter(
      (entry) => entry.messageIndex === index,
    );
    const foreignArtifact = decisions.some(
      ({ decision }) =>
        decision.action === "omitted" &&
        !decision.source.legacy &&
        (decision.reason === "provider-mismatch" ||
          decision.reason === "dialect-mismatch" ||
          decision.reason === "model-mismatch" ||
          decision.reason === "endpoint-unknown" ||
          decision.reason === "endpoint-mismatch"),
    );
    const hasCompatibleArtifact = decisions.some(
      ({ decision }) => decision.action === "replayed",
    );
    const replayableText = selectReasoningArtifactsForReplay({
      artifacts: reasoningArtifactsForMessage(message),
      target: plan.replay.target,
      context: { hasToolCalls: true, forceScope: forceReasoningReplay },
    }).some(
      (artifact) =>
        artifact.kind === "plaintext" && Boolean(reasoningArtifactText(artifact)?.trim()),
    );
    if (
      isTextOnlyModel(plan.route.provider, plan.route.model) ||
      ((plan.route.provider === "mistral" || plan.route.provider === "river" || plan.route.provider === "hinoki" || plan.route.provider === "sarvam") &&
        modelCatalogFacts(plan.route.provider, plan.route.model)?.tools === false) ||
      (foreignArtifact && !hasCompatibleArtifact) ||
      (forceReasoningReplay && !replayableText)
    ) {
      portable.add(message);
      const callIds = new Set(message.toolCalls.map((call) => call.id));
      for (
        let resultIndex = index + 1;
        plan.timeline.messages[resultIndex]?.role === "tool";
        resultIndex += 1
      ) {
        const result = plan.timeline.messages[resultIndex]!;
        if (result.toolCallId && callIds.has(result.toolCallId)) {
          portable.add(result);
        }
      }
    }
  }
  return portable.size ? portable : undefined;
}

export function chatCompletionsBodyFromPlan(
  plan: RequestPlanV1,
  extras: {
    reasoningStyle?: ReasoningStyle | undefined;
    includeStreamUsage?: boolean | undefined;
    reasoningArtifactReplayObserver?:
      ReasoningArtifactReplayObserver | undefined;
    forceReasoningReplay?: boolean | undefined;
    bodyExtras?: Readonly<Record<string, unknown>> | undefined;
    ephemeralCacheBreakpoints?: EphemeralCacheBreakpointMode | undefined;
  } = {},
): string {
  const portableHistory = portableToolHistory(
    plan,
    Boolean(extras.forceReasoningReplay),
  );
  const allowTools =
    !((plan.route.provider === "mistral" || plan.route.provider === "river" || plan.route.provider === "constellation" || plan.route.provider === "hinoki" || plan.route.provider === "sarvam") &&
      modelCatalogFacts(plan.route.provider, plan.route.model)?.tools === false) &&
    (plan.route.provider !== "openrouter" ||
    plan.policy.acceptedParameters === undefined ||
    plan.policy.acceptedParameters.includes("tools"));
  return emitChatCompletionsBody({
    model: plan.route.model,
    providerId: plan.route.provider,
    messages: [...plan.timeline.messages],
    maxTokens: plan.controls.requestedMaxTokens,
    temperature: plan.controls.temperature,
    stream: plan.controls.stream,
    cacheFields: cachePolicyFields({
      provider: plan.route.provider,
      model: plan.route.model,
      messages: plan.timeline.messages,
      policy: plan.policy.cache,
    }),
    bodyExtras: extras.bodyExtras,
    ephemeralCacheBreakpoints: extras.ephemeralCacheBreakpoints,
    includeStreamUsage: extras.includeStreamUsage,
    reasoning: plan.controls.reasoning,
    reasoningStyle: extras.reasoningStyle,
    supportsVision: plan.images.visionAccepted,
    control: {
      profile: {
        reasoning: plan.policy.reasoning,
        capabilities: { acceptedParameters: plan.policy.acceptedParameters },
      },
      willReplayReasoning: plan.replay.decisions.some(
        (entry) => entry.decision.action === "replayed",
      ),
      suppressed: plan.controls.controlSuppression !== undefined,
    },
    resolvedSampling: {
      temperature: plan.controls.temperature,
      topP: plan.controls.topP,
    },
    ...(plan.policy.limits.outputTokens !== undefined
      ? { outputTokenLimit: plan.policy.limits.outputTokens }
      : {}),
    tools:
      plan.tools.definitions.length && allowTools
        ? [...plan.tools.definitions]
        : undefined,
    toolChoice: allowTools ? plan.tools.choice : undefined,
    parallelToolCalls: allowTools ? plan.tools.parallelToolCalls : undefined,
    replayTarget: plan.replay.target,
    reasoningArtifactReplayObserver: extras.reasoningArtifactReplayObserver,
    ...(extras.forceReasoningReplay ? { forceReasoningReplay: true } : {}),
    ...(portableHistory ? { portableToolHistory: portableHistory } : {}),
  });
}
