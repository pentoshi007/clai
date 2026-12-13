import { CHATGPT_SUBSCRIPTION_DISPLAY_NAME } from "./provider-identity.js";
import {
  CODEX_API_BASE_URL,
  codexInstallationId,
  codexPromptCacheKey,
  codexRequestHeaders,
  codexWindowId,
  type CodexCredential,
} from "./codex-auth.js";
import { codexModelCatalog } from "./codex-models.js";
import { nearestAcceptedEffort } from "./reasoning-controls.js";
import { finalizeCodexBody } from "./codex-request.js";
import { META_STREAM_TERMINAL } from "./stream-terminal.js";
import { currentSessionAffinity } from "./session-affinity.js";
import type { ResponsesBodyExtrasContext, ResponsesDialectConfig } from "./responses-config.js";

export function codexConfigFor(credential: CodexCredential, serviceTier?: "priority"): ResponsesDialectConfig {
  const catalog = codexModelCatalog(credential);
  return {
    baseUrl: CODEX_API_BASE_URL,
    providerId: "codex",
    displayName: CHATGPT_SUBSCRIPTION_DISPLAY_NAME,
    artifactDialect: "openai-compatible",
    terminalPolicy: META_STREAM_TERMINAL,
    omitSampling: true,
    maxTokensField: "omit",
    toolStrict: false,
    omitParallelToolCalls: true,
    instructionsField: "leading-instructions",
    systemRole: "developer",
    buildHeaders(auth, accept, context) {
      const cacheKey = codexPromptCacheKey(context);
      const model = context?.model;
      const lite = model && catalog?.get(model)?.responsesLite;
      const routingHint = model && /^[a-zA-Z0-9._:/-]+$/.test(model)
        ? `model=${model}${serviceTier ? `;tier=${serviceTier}` : ""}` : undefined;
      return {
        "content-type": "application/json",
        accept,
        ...(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {}),
        ...codexRequestHeaders(
          credential.accountId,
          {
            ...(lite ? { "x-openai-internal-codex-responses-lite": "true" } : {}),
            ...(routingHint ? { "x-codex-routing-hint": routingHint } : {}),
          },
          credential.residency,
          cacheKey,
        ),
      };
    },
    reasoningPayload(reasoning, model) {
      const metadata = catalog?.get(model ?? "");
      const efforts = metadata?.supportedEfforts ?? [];
      let effort = metadata?.defaultEffort;
      if (reasoning) {
        effort = reasoning.enabled
          ? nearestAcceptedEffort(reasoning.effort, efforts) ?? reasoning.effort
          : nearestAcceptedEffort("none", efforts);
      }
      const summary = reasoning?.enabled && effort !== "none"
        ? metadata?.defaultSummary && metadata.defaultSummary !== "none" ? metadata.defaultSummary : "auto"
        : undefined;
      return {
        ...(effort ? { effort } : {}),
        ...(metadata?.supportsSummary !== false && summary && summary !== "none" ? { summary } : {}),
        ...(metadata?.responsesLite ? { context: "all_turns" } : {}),
      };
    },
    bodyExtras(context: ResponsesBodyExtrasContext) {
      const metadata = catalog?.get(context.model);
      const cacheKey = codexPromptCacheKey(context);
      const threadId = currentSessionAffinity() ?? cacheKey;
      return {
        ...(serviceTier ? { service_tier: serviceTier } : {}),
        tools: [],
        tool_choice: "auto",
        parallel_tool_calls: context.parallelToolCalls !== false
          && metadata?.supportsParallelToolCalls !== false && !metadata?.responsesLite,
        reasoning: {},
        client_metadata: {
          "x-codex-installation-id": codexInstallationId(),
          session_id: threadId,
          thread_id: threadId,
          "x-codex-window-id": codexWindowId(cacheKey),
        },
        ...(metadata?.supportsVerbosity && metadata.defaultVerbosity
          ? { text: { verbosity: metadata.defaultVerbosity } }
          : {}),
        store: false,
        include: ["reasoning.encrypted_content"],
        prompt_cache_key: cacheKey,
      };
    },
    finalizeBody(body, context) {
      const lite = catalog?.get(context.model)?.responsesLite === true;
      return finalizeCodexBody(body, lite);
    },
  };
}
