import type { ChatMessage, ReasoningArtifactReplayTarget, ResponsesReplay } from "../types.js";
import { isGrokProvider } from "./grok-family.js";
import { isGateway } from "./gateways/registry.js";
import { customDefinitionFor } from "./custom-profile-resolver.js";
import { fromWireName } from "./tool-protocol.js";
import { createReasoningArtifactProvenance, reasoningArtifactItems, reasoningArtifactsForMessage } from "./reasoning-artifacts.js";

import type { ResponsesDialectConfig } from "./responses-config.js";

function bindsReplayToEndpoint(provider: string): boolean {
  return isGrokProvider(provider) || isGateway(provider) || customDefinitionFor(provider)?.api === "responses";
}

export function preservesResponsesOutput(provider: string): boolean {
  return provider === "codex" || provider === "opencode-go" || bindsReplayToEndpoint(provider);
}

const REDACTED_CONTENT = /••••|\[REDACTED\]/i;

export function restoreResponsesReplay(message: ChatMessage): ChatMessage {
  const replay = message.responsesReplay;
  if (!replay || !preservesResponsesOutput(replay.provider) || !Array.isArray(replay.items)) return message;
  const damaged = replay.items.some((item) => item.type === "reasoning"
    && typeof item.encrypted_content === "string" && REDACTED_CONTENT.test(item.encrypted_content));
  if (!damaged) return message;
  const originals = reasoningArtifactsForMessage(message)
    .filter((artifact) => artifact.kind === "encrypted" && artifact.provenance.provider === replay.provider
      && (!artifact.provenance.model || artifact.provenance.model === replay.model))
    .flatMap(reasoningArtifactItems);
  const items = replay.items.flatMap((item) => {
    if (item.type !== "reasoning" || typeof item.encrypted_content !== "string"
      || !REDACTED_CONTENT.test(item.encrypted_content)) return [item];
    const original = typeof item.id === "string" ? originals.find((candidate) => candidate.id === item.id
      && typeof candidate.encrypted_content === "string" && !REDACTED_CONTENT.test(candidate.encrypted_content)) : undefined;
    return original ? [{ ...item, encrypted_content: original.encrypted_content }] : [];
  });
  return { ...message, responsesReplay: { ...replay, items } };
}

export function redactResponsesReplay(replay: ResponsesReplay, redact: (text: string) => string): ResponsesReplay {
  return {
    ...replay,
    items: replay.items.map((item) => {
      if (item.type !== "reasoning") return JSON.parse(redact(JSON.stringify(item))) as Record<string, unknown>;
      const { encrypted_content, ...visible } = item;
      const redacted = JSON.parse(redact(JSON.stringify(visible))) as Record<string, unknown>;
      return encrypted_content === undefined ? redacted : { ...redacted, encrypted_content };
    }),
  };
}

export function captureResponsesReplay(config: ResponsesDialectConfig, model: string, output: unknown): ResponsesReplay | undefined {
  const provider = config.providerId;
  if (!preservesResponsesOutput(provider) || !Array.isArray(output) || output.length === 0) return undefined;
  const items = output.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === "object" && !Array.isArray(item)
      && ["message", "reasoning", "function_call"].includes(item.type)),
  );
  if (items.length !== output.length) return undefined;
  const endpointHash = bindsReplayToEndpoint(provider) ? createReasoningArtifactProvenance({
    provider, model, dialect: config.artifactDialect, endpoint: config.baseUrl,
  }).endpointHash : undefined;
  return { provider, model, ...(endpointHash ? { endpointHash } : {}), items: structuredClone(items) };
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)));
  });
}

export function responsesReplayItems(message: ChatMessage, target: ReasoningArtifactReplayTarget): readonly Record<string, unknown>[] | undefined {
  const replay = restoreResponsesReplay(message).responsesReplay;
  if (!replay || replay.provider !== target.provider || replay.model !== target.model) return undefined;
  if (!preservesResponsesOutput(replay.provider) || !Array.isArray(replay.items)) return undefined;
  if (bindsReplayToEndpoint(replay.provider) && replay.endpointHash !== target.endpointHash) return undefined;
  let text = "";
  const calls: Array<{ id: unknown; name: string; args: unknown }> = [];
  for (const item of replay.items) {
    if (item.type === "message" && item.role === "assistant" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === "output_text" && typeof part.text === "string") text += part.text;
      }
    } else if (item.type === "function_call" && typeof item.arguments === "string" && typeof item.name === "string") {
      try {
        calls.push({ id: item.call_id, name: fromWireName(item.name) ?? item.name, args: JSON.parse(item.arguments) });
      } catch {
        return undefined;
      }
    } else if (item.type !== "reasoning") {
      return undefined;
    }
  }
  const currentCalls = (message.toolCalls ?? []).map(({ id, name, args }) => ({ id, name, args }));
  if (text.trim() !== message.content.trim() || canonicalJson(calls) !== canonicalJson(currentCalls)) return undefined;
  return replay.items;
}
