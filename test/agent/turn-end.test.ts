import { describe, expect, it } from "vitest";
import type { ToolCall } from "../../src/types.js";
import {
  resolveDeclaredTurnEnd,
  type DeclaredTurnEndInput,
} from "../../src/agent/turn/loop/declared-turn-end.js";
import {
  createTurnCompletionState,
  isTurnEndChecked,
  isTurnEndDeclared,
  recordTurnEndCheck,
} from "../../src/agent/turn/turn-completion.js";
import { createTurnCounters } from "../../src/agent/turn/turn-counters.js";
import { runMetaTool, type MetaToolPorts } from "../../src/agent/turn/tool-execution/meta-tools.js";
import { getToolDefinitions, RUNNER_META_TOOL_NAMES } from "../../src/tools/definitions.js";
import { isQuietMetaTool } from "../../src/app/adapters/quiet-meta-tools.js";
import { TURN_END_REASONS, TURN_END_TOOL_NAME, isTurnEndReason, routeDeclaresTurnEnd } from "../../src/tools/turn-end.js";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import { renderAgentSystemPrompt, renderCompactAgentSystemPrompt } from "../../src/prompts/index.js";

const turnEnd = (reason: unknown = "completed"): ToolCall => ({
  name: TURN_END_TOOL_NAME,
  args: { reason },
});

const declaration = (
  overrides: Partial<DeclaredTurnEndInput> = {},
): DeclaredTurnEndInput => ({
  declared: true,
  calls: [turnEnd()],
  outcomesNeedReview: false,
  visibleText: "All tests pass and the fix is committed.",
  stepsBeforeRound: 4,
  productiveSteps: 5,
  unreadResponders: false,
  ...overrides,
});

describe("turn.end registration", () => {
  it("is a quiet runner meta tool offered with a closed reason enum", () => {
    expect(RUNNER_META_TOOL_NAMES.has(TURN_END_TOOL_NAME)).toBe(true);
    expect(isQuietMetaTool(TURN_END_TOOL_NAME)).toBe(true);
    const definition = getToolDefinitions().find((entry) => entry.name === TURN_END_TOOL_NAME);
    expect(definition?.parameters).toMatchObject({
      required: ["reason"],
      properties: { reason: { enum: [...TURN_END_REASONS] } },
    });
  });

  const promptVariants = (turnEnd: boolean): string[] => [
    renderAgentSystemPrompt("fs.read, turn.end", { nativeTools: false, turnEnd }),
    renderAgentSystemPrompt("fs.read, turn.end", { nativeTools: true, turnEnd }),
    renderAgentSystemPrompt("fs.read, turn.end", { nativeTools: true, slimNative: false, turnEnd }),
    renderCompactAgentSystemPrompt("fs.read, turn.end", { nativeTools: false, turnEnd }),
    renderCompactAgentSystemPrompt("fs.read, turn.end", { nativeTools: true, turnEnd }),
  ];

  it("asks every prompt variant to send the final message and turn.end in one response when enabled", () => {
    for (const prompt of promptVariants(true)) {
      expect(prompt).toMatch(/final message[^\n]*turn\.end[^\n]*(same response|one response)|(same response|one response)[^\n]*final message[^\n]*turn\.end/);
    }
    const definition = getToolDefinitions().find((entry) => entry.name === TURN_END_TOOL_NAME);
    expect(definition?.description).toContain("then call turn.end in that same response");
  });

  it("leaves no turn.end guidance in any prompt variant when disabled", () => {
    for (const prompt of promptVariants(false)) {
      expect(prompt.replace("fs.read, turn.end", "fs.read")).not.toMatch(/turn[ .]end/i);
      expect(prompt).not.toMatch(/\S {2}\S/);
    }
    expect(renderAgentSystemPrompt("fs.read", { nativeTools: false })).toContain(
      "- After tools run, read outputs, then next tools or final prose.",
    );
    expect(renderCompactAgentSystemPrompt("fs.read", { nativeTools: false })).toContain(
      "After a tool result, next call or concise final answer.",
    );
  });

  it("includes Free 1 Savant without changing existing Meta or Muse routes", () => {
    for (const [provider, model] of [
      ["meta", "muse-spark-1.2"],
      ["meta", "muse-wonder-1.0"],
      ["freebuff", "meta/muse-spark-1.3-contributor"],
      ["omnirush", "meta-muse-spark"],
      ["free", "free-1/muse-spark-1.2-contributor-free"],
      ["free", "free-1/subq-savant-1.4-free"],
      ["free", "subq-savant-1.4-free"],
      ["free", " FREE-1/SUBQ-SAVANT-1.4-FREE "],
    ] as const) {
      expect(routeDeclaresTurnEnd(provider, model)).toBe(true);
    }
    for (const [provider, model] of [
      ["openai", "gpt-5"],
      ["anthropic", "claude-sonnet-4-5"],
      ["gemini", "gemini-2.5-pro"],
      ["kiro", "claude-opus-5.5-thinking"],
      ["nvidia", "openai/gpt-oss-20b"],
      ["free", "free-1/deepseek-v4.1-flash-free"],
      ["free", "free-2/subq-savant-1.4-free"],
      ["free", "free-1/subq-savant-1.5-free"],
      ["openrouter", "subq-savant-1.4-free"],
      ["subq", "subq-savant-1.4"],
    ] as const) {
      expect(routeDeclaresTurnEnd(provider, model)).toBe(false);
    }
  });

  it.each([
    ["meta", "muse-spark-1.2"],
    ["free", "free-1/subq-savant-1.4-free"],
  ] as const)("offers and documents turn.end on %s / %s but not on unrelated routes", (provider, model) => {
    for (const toolCalling of ["native", "text"] as const) {
      for (const compact of [false, true]) {
        const routing = createToolRouting({
          mode: "agent",
          mcpPresent: false,
          subagents: false,
          toolCalling,
          useCompactSystemPrompt: () => compact,
        });
        const native = toolCalling === "native";
        const enabled = routing.buildStableSystemContent(native, provider, model);
        const other = routing.buildStableSystemContent(native, "openai", "gpt-5");
        expect(routing.routeToolNames(provider, model)).toContain(TURN_END_TOOL_NAME);
        expect(routing.routeToolNames("openai", "gpt-5")).not.toContain(TURN_END_TOOL_NAME);
        expect(enabled).toContain("turn.end");
        expect(other).not.toMatch(/turn[ .]end/i);
        if (native) {
          expect(routing.selectToolDefs(true, compact, provider, model)!.map((tool) => tool.name)).toContain(TURN_END_TOOL_NAME);
          expect(routing.selectToolDefs(true, compact, "openai", "gpt-5")!.map((tool) => tool.name)).not.toContain(TURN_END_TOOL_NAME);
        }
      }
    }
  });

  it("accepts only the declared reasons", () => {
    for (const reason of TURN_END_REASONS) expect(isTurnEndReason(reason)).toBe(true);
    expect(isTurnEndReason("done")).toBe(false);
    expect(isTurnEndReason(undefined)).toBe(false);
  });
});

describe("turn completion state", () => {
  it("starts undeclared and unchecked for every new turn", () => {
    const counters = createTurnCounters();
    expect(counters.completion).toEqual(createTurnCompletionState());
    expect(isTurnEndDeclared(counters.completion, 0)).toBe(false);
    expect(isTurnEndChecked(counters.completion, 0)).toBe(false);
    expect(createTurnCounters().completion).not.toBe(counters.completion);
  });

  it("scopes a check to the productive step it was issued at", () => {
    const state = createTurnCompletionState();
    recordTurnEndCheck(state, 3, "Done.");
    expect(isTurnEndChecked(state, 3)).toBe(true);
    expect(isTurnEndChecked(state, 4)).toBe(false);
  });
});

describe("resolveDeclaredTurnEnd", () => {
  it("finishes with the visible reply and the declared reason", () => {
    const state = createTurnCompletionState();
    const decision = resolveDeclaredTurnEnd(state, declaration({ calls: [turnEnd("answered")] }));
    expect(decision).toEqual({
      kind: "finish",
      answer: "All tests pass and the fix is committed.",
      reason: "answered",
    });
    expect(isTurnEndDeclared(state, 5)).toBe(true);
  });

  it("finishes alongside successful plan bookkeeping", () => {
    const decision = resolveDeclaredTurnEnd(
      createTurnCompletionState(),
      declaration({ calls: [{ name: "task.update", args: { taskId: "t2", state: "done" } }, turnEnd()] }),
    );
    expect(decision.kind).toBe("finish");
  });

  it("does not count a declaration whose sibling outcomes still need review", () => {
    const state = createTurnCompletionState();
    const decision = resolveDeclaredTurnEnd(
      state,
      declaration({ calls: [{ name: "shell.exec", args: { command: "npm test" } }, turnEnd()], outcomesNeedReview: true }),
    );
    expect(decision).toEqual({ kind: "continue" });
    expect(isTurnEndDeclared(state, 5)).toBe(false);
  });

  it("does not finish while Responder results are unread", () => {
    const state = createTurnCompletionState();
    expect(resolveDeclaredTurnEnd(state, declaration({ unreadResponders: true }))).toEqual({ kind: "continue" });
    expect(isTurnEndDeclared(state, 5)).toBe(false);
  });

  it("ignores rounds without a successful declaration", () => {
    expect(resolveDeclaredTurnEnd(createTurnCompletionState(), declaration({ declared: false }))).toEqual({
      kind: "continue",
    });
  });

  it("reuses the checked reply when the check is answered by turn.end alone", () => {
    const state = createTurnCompletionState();
    recordTurnEndCheck(state, 4, "Should I also regenerate the index?");
    const decision = resolveDeclaredTurnEnd(
      state,
      declaration({ calls: [turnEnd("needs_user_input")], visibleText: "  " }),
    );
    expect(decision).toEqual({
      kind: "finish",
      answer: "Should I also regenerate the index?",
      reason: "needs_user_input",
    });
  });

  it("asks once for a final message when a bare declaration has nothing to show", () => {
    const state = createTurnCompletionState();
    const bare = declaration({ visibleText: "" });
    expect(resolveDeclaredTurnEnd(state, bare)).toEqual({ kind: "request-final-message" });
    expect(resolveDeclaredTurnEnd(state, { ...bare, stepsBeforeRound: 5, productiveSteps: 6 })).toEqual({
      kind: "finish",
      answer: "",
      reason: "completed",
    });
  });

  it("does not reuse a checked reply from an earlier step", () => {
    const state = createTurnCompletionState();
    recordTurnEndCheck(state, 2, "Stale reply.");
    expect(resolveDeclaredTurnEnd(state, declaration({ visibleText: "" }))).toEqual({
      kind: "request-final-message",
    });
  });
});

describe("turn.end meta tool", () => {
  const run = async (call: ToolCall) => {
    const emitted: string[] = [];
    const ports = new Proxy({} as MetaToolPorts, {
      get: (_target, key) =>
        key === "emitToolResult"
          ? (_result: unknown, output: string) => emitted.push(output)
          : () => undefined,
    });
    const outcome = await runMetaTool(ports, call);
    return { outcome, emitted };
  };

  it("records a valid declaration as a successful tool result", async () => {
    const { outcome, emitted } = await run(turnEnd("blocked"));
    expect(outcome.kind).toBe("handled");
    if (outcome.kind !== "handled") return;
    expect(outcome.result.ok).toBe(true);
    expect(emitted[0]).toMatch(/^Turn end declared: blocked\./);
  });

  it("rejects an unknown reason without ending the turn", async () => {
    const { outcome } = await run(turnEnd("finished"));
    expect(outcome.kind).toBe("handled");
    if (outcome.kind !== "handled") return;
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.contextOutput).toContain(TURN_END_REASONS.join(", "));
  });
});
