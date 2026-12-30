import type { CompletionRequest, ProviderId } from "../../types.js";
import { anthropicToolBodyFields, toAnthropicToolMessages } from "../adapters/anthropic-tools.js";
import { anthropicSystemBlocks } from "../anthropic.js";
import { compileRequestPlan, type RequestPlanV1 } from "../request-plan.js";
import { firstSystemPrompt } from "../system-messages.js";
import { imageCapableMessages } from "./capability-errors.js";

function cachedAnthropicTools({ definitions, choice }: RequestPlanV1["tools"]) {
  const fields = anthropicToolBodyFields({ tools: [...definitions], toolChoice: choice });
  const tools = fields.tools;
  if (!Array.isArray(tools) || !tools.length) return fields;
  const last = tools[tools.length - 1];
  tools[tools.length - 1] = { ...last, cache_control: { type: "ephemeral" } };
  return fields;
}

export function cachedMessagesBody(
  provider: ProviderId,
  request: CompletionRequest,
  stream: boolean,
  endpoint: string,
  output: (plan: RequestPlanV1, model: string) => Record<string, unknown>,
  cache = true,
): string {
  const model = request.model ?? "";
  const plan = compileRequestPlan({
    provider,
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
  const prompt = firstSystemPrompt(request.messages);
  const system = cache ? anthropicSystemBlocks(prompt) : prompt;
  const toolFields = cache ? cachedAnthropicTools(plan.tools) : anthropicToolBodyFields({ tools: [...plan.tools.definitions], toolChoice: plan.tools.choice });
  const systemCached = Array.isArray(system) && system.some((block) => "cache_control" in block);
  const messages = toAnthropicToolMessages(
    imageCapableMessages(provider, model, [...plan.timeline.messages]),
    {
      target: plan.replay.target,
      observe: request.onReasoningArtifactReplayDecision,
      cacheConversation: cache,
      maxBreakpoints: 4 - (toolFields.tools ? 1 : 0) - (systemCached ? 1 : 0),
    },
  );
  return JSON.stringify({
    model,
    system,
    messages,
    ...output(plan, model),
    ...(stream ? { stream: true } : {}),
    ...toolFields,
  });
}
