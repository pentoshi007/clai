import { describe, expect, it } from "vitest";
import type { CompletionResult } from "../../src/types.js";
import {
  parseTextToolCall,
  recoverBareToolCall,
  replyTextParts,
  unrunCallProblem,
} from "../../src/agent/turn/loop/reply-call-detection.js";

const FENCED_READ = '```tool\n{"name":"fs.read","args":{"path":"a.ts"}}\n```';

function parts(text: string, reasoning?: string) {
  const reply: CompletionResult = { provider: "openai", model: "m", text, finishReason: "stop" };
  return replyTextParts(reasoning ? { ...reply, reasoningBlock: { text: reasoning } } : reply);
}

describe("reply call detection shared by the main agent and subagents", () => {
  it("parses visible calls first and falls back to provider reasoning", () => {
    expect(parseTextToolCall(parts(FENCED_READ), false)).toMatchObject({ call: { name: "fs.read" }, source: "visible" });
    expect(parseTextToolCall(parts("Reading.", FENCED_READ), false)).toMatchObject({ call: { name: "fs.read" }, source: "thinking" });
    expect(parseTextToolCall(parts("Plain answer."), false)).toBeUndefined();
  });

  it("infers bare tool arguments and flags arguments without a tool name", () => {
    expect(recoverBareToolCall(parts('{"path":"a.ts","pattern":"x"}'))).toMatchObject({ detected: { call: { name: "fs.read" }, source: "visible" } });
    expect(recoverBareToolCall(parts('{"path":"a.ts"}'))).toEqual({ argsOnly: true });
  });

  it.each([
    ['{"path":"a.ts"}', true, { kind: "bare-arguments" }],
    ['<｜DSML｜tool_calls>\n<｜DSML｜invoke name="fs_read">', false, { kind: "sentinel", dsml: true }],
    ["<|tool_calls_section_begin|> <|tool_call_begin|>functions.fs_read:0", false, { kind: "sentinel", dsml: false }],
    ['Listing.\n{"command":"ls","timeoutMs":5000}', true, { kind: "detached-arguments", start: 9 }],
    ['```tool\n{"name":"fs.read","args":{"path":"src/ex', false, { kind: "truncated" }],
    ['```tool\n{"name":\n```', false, { kind: "malformed-fence" }],
    ["Plain answer.", false, undefined],
  ])("classifies the unrun call in %j", (visible, bareArgsOnly, expected) => {
    expect(unrunCallProblem({ visible, bareArgsOnly })).toEqual(expected);
  });

  it("reports a named markup problem before any other kind", () => {
    expect(unrunCallProblem({ visible: '{"path":"a.ts"}', bareArgsOnly: true, markupProblem: "unknown tool" })).toEqual({ kind: "markup", problem: "unknown tool" });
  });
});
