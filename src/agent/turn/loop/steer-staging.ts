import { imageBudgetFor } from "../../../attachments/image-content.js";
import { imagePayloadBytes, imageRetentionLimits } from "../../../attachments/image-retention.js";
import { attachmentDisplayText } from "../../../attachments/labels.js";
import { resolveTurnInput } from "../../../attachments/service.js";
import { hasMcpMentionSyntax } from "../../../mcp/mentions.js";
import { hasReaMention } from "../../../rea/workflow.js";
import type { ChatMessage } from "../../../types.js";
import { extractMentionTokens } from "../../../ui/mentions/expand.js";
import { buildTurnHistory } from "../../tool-call-parser.js";
import type { SteerBatch, SteerEntry } from "../steering.js";
import { createTurnCompletionState } from "../turn-completion.js";
import type { TurnLoopDeps } from "./deps.js";
import type { TurnLoopState } from "./state.js";

type SteeringDeps = Pick<TurnLoopDeps, "messages" | "options" | "steering" | "emit" | "writeNotice" | "counters"> & {
  readonly loop: Pick<TurnLoopState, "provider" | "model">;
};

async function attachSteerImages(deps: SteeringDeps, message: ChatMessage, preceding: readonly ChatMessage[]): Promise<ChatMessage | string> {
  const { provider, model } = deps.loop;
  const prepared = await resolveTurnInput({ provider, model, prompt: message.content, mode: deps.options.mode ?? "agent", signal: deps.options.signal });
  if (prepared.model !== model) return "its attachment requires a different model";
  if (prepared.imageIssues.length) return prepared.imageIssues.join("; ");
  if (!prepared.images.length) {
    return prepared.attachments.some(file => file.kind === "image") ? "the active model cannot attach its image" : message;
  }
  const images = [...preceding.flatMap((prior) => prior.images ?? []), ...prepared.images];
  const budget = imageRetentionLimits(imageBudgetFor(provider, model));
  if (images.length > budget.maxCount || images.reduce((sum, image) => sum + imagePayloadBytes(image), 0) > budget.maxTotalBytes) {
    return "its images need more room than this turn has available";
  }
  return { ...message, images: [...prepared.images] };
}

function prepareSteer(deps: SteeringDeps, entry: SteerEntry, preceding: readonly ChatMessage[]) {
  const text = entry.text;
  if (hasMcpMentionSyntax(text) || hasReaMention(text)) return "the referenced tools are selected at turn start";
  const message: ChatMessage = { role: "user", content: text };
  if (entry.displayPrompt === null || entry.displayPrompt === "") message.internal = true;
  return extractMentionTokens(text).length ? attachSteerImages(deps, message, preceding) : message;
}

async function prepareBatch(deps: SteeringDeps, batch: SteerBatch) {
  const messages = deps.messages.slice();
  const entries: SteerEntry[] = [];
  const tail: ChatMessage[] = [];
  for (const entry of batch.entries) {
    deps.options.signal?.throwIfAborted();
    const message = await prepareSteer(deps, entry, messages);
    deps.options.signal?.throwIfAborted();
    if (typeof message === "string") {
      batch.keepQueued(entry.id);
      deps.writeNotice("info", `Follow-up queued for a separate turn: ${message}.`);
      continue;
    }
    entries.push(entry);
    tail.push(message);
    messages.push(message);
  }
  return { messages, entries, tail };
}

export async function withSteerRequest<T>(
  deps: SteeringDeps,
  dispatch: (messages: ChatMessage[], onSubmitted: () => void) => Promise<T>,
): Promise<T> {
  const batch = deps.steering?.claim();
  const submitted = () => deps.emit({ type: "model-submitted" });
  if (!batch) return dispatch(deps.messages, submitted);
  let accepted = false;
  try {
    const { messages, entries, tail } = await prepareBatch(deps, batch);
    deps.options.signal?.throwIfAborted();
    return await dispatch(messages, () => {
      if (accepted) return;
      accepted = true;
      deps.messages.push(...tail);
      submitted();
      try {
        for (const { text, displayPrompt } of entries) {
          const label = displayPrompt === null ? null : attachmentDisplayText(displayPrompt ?? text);
          deps.emit({ type: "user-steer", text, ...(label !== text || displayPrompt !== undefined ? { displayPrompt: label } : {}) });
        }
      } finally {
        batch.settle();
      }
      if (!tail.length) return;
      Object.assign(deps.counters.completion, createTurnCompletionState());
      deps.counters.consecutiveModelOnlyRounds = 0;
      deps.options.onMessages?.(buildTurnHistory(deps.messages, ""));
    });
  } finally {
    if (!accepted) batch.release();
  }
}
