import type {
  ChatMessage,
  ProviderId,
  ReasoningPreference,
  ToolDefinition,
} from "../../../types.js";
import { routeReasoningIsMandatory, type resolveToolDialect } from "../../../llm/capabilities.js";
import { opencodeGoReasoningAlwaysOn } from "../../../llm/opencode-go-profile.js";
import { routeOutputTokenLimit } from "../../../llm/provider-profiles.js";
import {
  buildContextBreakdown,
  contextBreakdownAuditPayload,
} from "../../context-breakdown.js";
import {
  freeTierGuardNotices,
  resolveStepMaxTokens,
} from "../../reliability-policy.js";
import { autoCompactTriggerTokens } from "../../request-budget.js";
import {
  assertValidToolProtocol,
  repairToolProtocol,
} from "../../tool-history.js";
import {
  accountAssembledRequest,
  type RequestAccounting,
  RequestOverLimitError,
  resolveEffectiveContextLimit,
} from "../../request-accounting.js";

export interface RequestAssemblyState {
  freeTierConsecutiveFailures: number;
  truncatedBudgetRounds: number;
  continuationBudgetFloor: number;
}

export interface RequestAssemblyPorts {
  readonly messages: ChatMessage[];
  readonly provider: ProviderId;
  readonly model: string;
  readonly dialect: ReturnType<typeof resolveToolDialect>;
  readonly nativeToolsActive: boolean;
  readonly thinking: ReasoningPreference | undefined;
  readonly step: number;
  readonly contextLimitTokens: number | undefined;
  readonly measureRequestTokens?: ((estimatedTokens: number) => number | undefined) | undefined;
  readonly estimateRequestTokens: (messages: readonly ChatMessage[]) => number;
  readonly selectTools: () => ToolDefinition[] | undefined;
  readonly notify: (level: "info" | "warn", message: string) => void;
  readonly audit: (
    event: string,
    payload: Readonly<Record<string, string | number | boolean | undefined>>,
  ) => Promise<void>;
}

export interface AssembledRequest {
  readonly tools: ToolDefinition[] | undefined;
  readonly toolsAttached: boolean;
  readonly estimatedInputTokens: number;
  readonly stepMaxTokens: number;
  readonly rawRequestTokens: number;
}

const showFreeTierAdvisories = (
  ports: RequestAssemblyPorts,
  state: RequestAssemblyState,
): void => {
  for (const notice of freeTierGuardNotices({
    provider: ports.provider,
    consecutiveFailures: state.freeTierConsecutiveFailures,
  })) {
    ports.notify("info", notice);
  }
};

const overLimitMessage = (
  requestTokens: number,
  safeTokens: number,
): string =>
  `request (~${requestTokens.toLocaleString()} tokens) exceeds the model's safe context window (~${safeTokens.toLocaleString()} tokens) — run /compact, trim large outputs, or raise the session context limit`;

export function stepBudget(
  ports: Pick<RequestAssemblyPorts, "provider" | "model" | "contextLimitTokens" | "nativeToolsActive" | "thinking">,
  state: Pick<RequestAssemblyState, "truncatedBudgetRounds" | "continuationBudgetFloor">,
  toolsAttached: boolean,
) {
  const routeOutputLimit = routeOutputTokenLimit(ports.provider, ports.model);
  const mandatoryThinking =
    (ports.provider === "subq" && routeReasoningIsMandatory(ports.provider, ports.model)) ||
    (ports.provider === "opencode-go" && opencodeGoReasoningAlwaysOn(ports.model));
  const stepBudgetInput = {
    nativeToolsActive: ports.nativeToolsActive,
    toolsAttached,
    truncationDepth: state.truncatedBudgetRounds,
    thinkingEnabled: mandatoryThinking || Boolean(ports.thinking?.enabled),
    minimumTokens: state.continuationBudgetFloor,
  };
  const preferred = resolveStepMaxTokens({ ...stepBudgetInput, outputTokenLimit: routeOutputLimit });
  const unknownLimit = resolveStepMaxTokens(stepBudgetInput);
  const fallback = Math.min(unknownLimit, routeOutputLimit ?? unknownLimit);
  const { limitTokens, safetyMarginTokens, reservedOutputTokens } = resolveEffectiveContextLimit({
    provider: ports.provider,
    model: ports.model,
    contextLimitTokens: ports.contextLimitTokens,
  });
  const smallWindow = limitTokens !== undefined && fallback + safetyMarginTokens + reservedOutputTokens >= limitTokens;
  const minimumStepMaxTokens = smallWindow ? Math.max(1, Math.min(fallback, reservedOutputTokens)) : fallback;
  const availableOutputTokens = (requestTokens: number): number => {
    if (preferred <= fallback) return minimumStepMaxTokens;
    const free = limitTokens === undefined ? preferred : limitTokens - requestTokens - safetyMarginTokens;
    return Math.max(minimumStepMaxTokens, Math.min(preferred, free));
  };
  return { routeOutputLimit, minimumStepMaxTokens, availableOutputTokens };
}

async function enforceRequestLimit(ports: RequestAssemblyPorts, accounting: RequestAccounting, measuredTokens: number | undefined) {
  const { effectiveSafeTokens, source, reservedOutputTokens, safetyMarginTokens } = accounting.limit;
  const requestTokens = measuredTokens ?? accounting.requestTokens;
  if (effectiveSafeTokens === undefined || requestTokens <= effectiveSafeTokens) return;
  await ports.audit("agent.request.over-limit-blocked", {
    provider: ports.provider,
    model: ports.model,
    requestTokens,
    tokenMeasurement: measuredTokens === undefined ? "estimated" : "provider-reported",
    estimatedTokens: accounting.requestTokens,
    effectiveSafeTokens,
    limitSource: source,
    reservedOutputTokens,
    safetyMarginTokens,
  });
  ports.notify("warn", overLimitMessage(requestTokens, effectiveSafeTokens));
  throw new RequestOverLimitError(
    `request (~${requestTokens.toLocaleString()} tokens) exceeds the effective safe context limit (~${effectiveSafeTokens.toLocaleString()} tokens); dispatch blocked`,
  );
}

export const assembleRequest = async (
  ports: RequestAssemblyPorts,
  state: RequestAssemblyState,
): Promise<AssembledRequest> => {
  const tools = ports.selectTools();
  const toolsAttached = Boolean(tools?.length);
  showFreeTierAdvisories(ports, state);
  const { routeOutputLimit, minimumStepMaxTokens, availableOutputTokens } = stepBudget(ports, state, toolsAttached);
  repairToolProtocol(ports.messages);
  assertValidToolProtocol(ports.messages);
  const contextBreakdown = buildContextBreakdown(ports.messages, toolsAttached ? tools : undefined);
  const estimatedInputTokens = ports.estimateRequestTokens(ports.messages);

  const finalAccounting = accountAssembledRequest({
    provider: ports.provider,
    model: ports.model,
    messages: ports.messages,
    stream: true,
    reservedOutputTokens: minimumStepMaxTokens,
    reasoning: ports.thinking,
    ...(toolsAttached ? { tools, toolChoice: "auto" as const, parallelToolCalls: true } : {}),
    ...(ports.contextLimitTokens !== undefined ? { contextLimitTokens: ports.contextLimitTokens } : {}),
  }).accounting;
  const measuredTokens = ports.measureRequestTokens?.(estimatedInputTokens);
  const stepMaxTokens = availableOutputTokens(measuredTokens ?? finalAccounting.requestTokens);

  await ports.audit("agent.turn", {
    provider: ports.provider,
    model: ports.model,
    tool_protocol: toolsAttached ? "native" : "text",
    dialect: ports.dialect,
    step: ports.step,
    ...contextBreakdownAuditPayload(contextBreakdown),
    compactTriggerTokens: autoCompactTriggerTokens({
      provider: ports.provider,
      model: ports.model,
      ...(ports.contextLimitTokens !== undefined
        ? { contextLimitTokens: ports.contextLimitTokens }
        : {}),
    }),
    maxTokensBudget: stepMaxTokens,
    ...(routeOutputLimit !== undefined
      ? { outputTokenLimit: routeOutputLimit }
      : {}),
  });

  await enforceRequestLimit(ports, finalAccounting, measuredTokens);

  return {
    tools,
    toolsAttached,
    estimatedInputTokens,
    stepMaxTokens,
    rawRequestTokens: finalAccounting.rawRequestTokens,
  };
};
