import type { CompletionResult, ToolCall } from "../../../types.js";
import {
  countToolFences,
  looksLikeTruncatedToolCall,
  parseToolCall,
  recognizeBareToolJson,
} from "../../tool-call-parser.js";
import { DSML_ANY_RE } from "../../parser/dsml.js";
import { hasSqmlCall } from "../../parser/sqml.js";
import { detachedArgumentStart } from "../../parser/detached-arguments.js";
import { stripToolCallSurfaces } from "../../../ui-core/rendering/strip-tool-surfaces.js";
import { interpretCompletion, type AssistantTextParts } from "./completion-interpretation.js";

const SENTINEL_TOOL_CALL =
  /<\|tool_call(?:s_section)?_begin\|>|<\|tool_call_argument_begin\|>|<\s*[|｜]+\s*tool[_▁\s](?:calls?[_▁\s]begin|sep)\s*[|｜]+\s*>/i;

const FENCED_CALL_SHAPE = /```tool\s*\n[\s\S]*?"(?:name|args)"\s*:/i;

export type CallTextSource = "visible" | "thinking";

export interface DetectedTextCall {
  readonly call: ToolCall;
  readonly source: CallTextSource;
}

export interface BareCallRecovery {
  readonly detected?: DetectedTextCall | undefined;
  readonly argsOnly: boolean;
}

export type UnrunCallProblem =
  | { readonly kind: "markup"; readonly problem: string }
  | { readonly kind: "detached-arguments"; readonly start: number }
  | { readonly kind: "bare-arguments" }
  | { readonly kind: "sentinel"; readonly dsml: boolean }
  | { readonly kind: "truncated" }
  | { readonly kind: "malformed-fence" };

export interface UnrunCallInput {
  readonly visible: string;
  readonly thinking?: string | undefined;
  readonly bareArgsOnly: boolean;
  readonly markupProblem?: string | undefined;
}

export const BARE_CALL_NOTICE: Readonly<Record<CallTextSource, string>> = {
  visible: "recovered an unfenced tool call from bare JSON",
  thinking: "recovered an unfenced tool call from thinking content",
};

export const replyTextParts = (completion: CompletionResult): AssistantTextParts =>
  interpretCompletion({ completion, streamedReasoningText: "", interruptedVisible: "" }).assistantText;

export function parseTextToolCall(text: AssistantTextParts, strict: boolean): DetectedTextCall | undefined {
  const visible = parseToolCall(text.visible, { strict });
  if (visible) return { call: visible, source: "visible" };
  if (!text.hasThinking) return undefined;
  const thinking = parseToolCall(text.thinkContent, { strict, fromThinking: true });
  return thinking ? { call: thinking, source: "thinking" } : undefined;
}

export function recoverBareToolCall(text: AssistantTextParts): BareCallRecovery {
  const visible = recognizeBareToolJson(text.visible);
  if (visible?.call) return { detected: { call: visible.call, source: "visible" }, argsOnly: false };
  const thinking = text.hasThinking ? recognizeBareToolJson(text.thinkContent) : undefined;
  const argsOnly = Boolean(visible?.argsOnly || thinking?.argsOnly);
  return thinking?.call ? { detected: { call: thinking.call, source: "thinking" }, argsOnly } : { argsOnly };
}

const hasSentinelMarkup = (text: string): boolean =>
  SENTINEL_TOOL_CALL.test(text) || DSML_ANY_RE.test(text) || hasSqmlCall(text);

function sentinelSource(visible: string, thinking?: string): string | undefined {
  if (hasSentinelMarkup(visible)) return visible;
  if (thinking && hasSentinelMarkup(thinking) && !stripToolCallSurfaces(visible).trim()) return thinking;
  return undefined;
}

export function unrunCallProblem(input: UnrunCallInput): UnrunCallProblem | undefined {
  const { visible } = input;
  if (input.markupProblem) return { kind: "markup", problem: input.markupProblem };
  const start = detachedArgumentStart(visible);
  if (start !== undefined) return { kind: "detached-arguments", start };
  if (input.bareArgsOnly && visible.startsWith("{")) return { kind: "bare-arguments" };
  const sentinel = sentinelSource(visible, input.thinking);
  if (sentinel) return { kind: "sentinel", dsml: DSML_ANY_RE.test(sentinel) };
  if (looksLikeTruncatedToolCall(visible)) return { kind: "truncated" };
  return countToolFences(visible) && FENCED_CALL_SHAPE.test(visible) ? { kind: "malformed-fence" } : undefined;
}
