import type { ChatMessage, CompletionResult, NativeToolCall, ToolCall } from "../../types.js";
import { getConfig } from "../../store/config.js";
import { fromWireName } from "../../llm/tool-protocol.js";
import { namedToolProblem } from "../parser/parse-entry.js";
import { bindToolCalls } from "../turn/loop/call-binding.js";
import { canonicalizeTurnCall, type ToolNameCanonicalizer } from "../turn/loop/canonicalize-turn-call.js";
import type { AssistantTextParts } from "../turn/loop/completion-interpretation.js";
import {
  parseTextToolCall,
  recoverBareToolCall,
  replyTextParts,
  unrunCallProblem,
  type UnrunCallProblem,
} from "../turn/loop/reply-call-detection.js";

export interface ReplyCalls {
  readonly calls: ToolCall[];
  readonly native?: NativeToolCall[] | undefined;
  readonly problem?: string | undefined;
}

interface TextCall {
  readonly call: ToolCall | undefined;
  readonly argsOnly: boolean;
}

const NO_TEXT_CALL: TextCall = { call: undefined, argsOnly: false };

function childToolNames(mcp: ToolNameCanonicalizer | undefined): ToolNameCanonicalizer {
  const canonicalizeToolName = (name: string): string => mcp?.canonicalizeToolName(name) ?? fromWireName(name) ?? name;
  const getTool = mcp?.getTool?.bind(mcp);
  return getTool ? { canonicalizeToolName, getTool } : { canonicalizeToolName };
}

export function nativeReplyCalls(completion: CompletionResult): NativeToolCall[] | undefined {
  if (!completion.toolCalls?.length) return undefined;
  const ids = completion.toolCalls.map((call) => call.id);
  if (ids.some((id) => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length) throw new Error("Incomplete report: invalid native tool call ids");
  return completion.toolCalls;
}

export function readReplyCalls(reply: CompletionResult, history: readonly ChatMessage[], mcp: ToolNameCanonicalizer | undefined, reporting: boolean): ReplyCalls {
  const names = childToolNames(mcp);
  const native = nativeReplyCalls(reply);
  return native ? boundNativeCalls(native, names) : boundTextCalls(reply, history, names, reporting);
}

export function canonicalCalls(calls: readonly ToolCall[], mcp: ToolNameCanonicalizer | undefined): ToolCall[] {
  const names = childToolNames(mcp);
  return calls.map((call) => ({ ...call, ...canonicalizeTurnCall(call, names) }));
}

function boundNativeCalls(native: NativeToolCall[], names: ToolNameCanonicalizer): ReplyCalls {
  const bound = bindToolCalls({ nativeToolCalls: native, visible: "", thinkContent: "", primaryCall: undefined, mcpRuntime: names });
  const calls = bound.map(({ id, call }) => ({ ...call, id }));
  const unusable = [...new Set(calls.filter((call) => call.args.__nativeParseError).map((call) => call.name))];
  if (!unusable.length) return { calls, native };
  return { calls: [], native, problem: `The arguments of ${unusable.join(", ")} were not valid JSON, so nothing ran` };
}

function textCall(text: AssistantTextParts, reporting: boolean): TextCall {
  const parsed = parseTextToolCall(text, reporting || getConfig().parserStrict);
  if (parsed || reporting) return { call: parsed?.call, argsOnly: false };
  const bare = recoverBareToolCall(text);
  return { call: bare.detected?.call, argsOnly: bare.argsOnly };
}

function boundTextCalls(reply: CompletionResult, history: readonly ChatMessage[], names: ToolNameCanonicalizer, reporting: boolean): ReplyCalls {
  const text = replyTextParts(reply);
  const markupProblem = namedToolProblem(text.visible, history);
  const found = markupProblem ? NO_TEXT_CALL : textCall(text, reporting);
  if (found.call) {
    const bound = bindToolCalls({ nativeToolCalls: [], visible: text.visible, thinkContent: text.thinkContent, primaryCall: found.call, mcpRuntime: names });
    return { calls: bound.map(({ call }) => call) };
  }
  const problem = unrunCallProblem({ visible: text.visible, thinking: text.thinkContent, bareArgsOnly: found.argsOnly, markupProblem });
  return problem ? { calls: [], problem: `Tool call not run: ${unrunCallText(problem)}` } : { calls: [] };
}

function unrunCallText(problem: UnrunCallProblem): string {
  switch (problem.kind) {
    case "markup": return problem.problem;
    case "sentinel": return problem.dsml ? "malformed DSML tool-call markup" : "malformed tool-call markup";
    case "detached-arguments": return "tool arguments without a complete named call";
    case "bare-arguments": return "incomplete tool arguments";
    case "truncated": return "incomplete or truncated tool call";
    case "malformed-fence": return "malformed fenced tool call";
  }
}
