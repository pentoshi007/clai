import { describe, expect, it } from "vitest";
import { providerIds, type ChatMessage, type ToolCall } from "../../src/types.js";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import { renderAgentSystemPrompt, renderCompactAgentSystemPrompt } from "../../src/prompts/index.js";
import { getToolDefinitions, RUNNER_META_TOOL_NAMES } from "../../src/tools/definitions.js";
import { isQuietMetaTool } from "../../src/app/adapters/quiet-meta-tools.js";
import { finalizeTurn } from "../../src/agent/turn/finalizer.js";
import { runMetaTool, type MetaToolPorts } from "../../src/agent/turn/tool-execution/meta-tools.js";
import { TURN_END_MAX_REMINDERS, turnEndFallbackText } from "../../src/agent/turn-end.js";

it("accepts advertised short stop reasons in strict tool schemas", () => {
  const tool = getToolDefinitions().find(entry => entry.name === "turn.end");
  expect(tool?.parameters).toMatchObject({ properties: { reason: { enum: expect.arrayContaining(["1", "2", "3", "4", "followup_on_existing_work"]) } } });
});

it("does not announce assessment closure when only the requested work is complete", () => {
  const text = turnEndFallbackText({ reason: "followup_on_existing_work", summary: "" });
  expect(text).not.toMatch(/assessment closed/i);
  expect(text).toContain("requested");
});

describe("turn.end scoping", () => {
  it("keeps turn.end out of RUNNER_META_TOOL_NAMES and quiet meta tools while registering its schema", () => {
    expect(RUNNER_META_TOOL_NAMES.has("turn.end")).toBe(false);
    expect(isQuietMetaTool("turn.end")).toBe(false);
    expect(getToolDefinitions().some((entry) => entry.name === "turn.end")).toBe(true);
  });

  it("omits turn.end guidance from developer prompt variants", () => {
    const prompts = [
      renderAgentSystemPrompt("fs.read", { nativeTools: false }),
      renderAgentSystemPrompt("fs.read", { nativeTools: true }),
      renderAgentSystemPrompt("fs.read", { nativeTools: true, slimNative: false }),
      renderCompactAgentSystemPrompt("fs.read", { nativeTools: false }),
      renderCompactAgentSystemPrompt("fs.read", { nativeTools: true }),
    ];
    for (const prompt of prompts) {
      expect(prompt).not.toMatch(/turn[ .]end/i);
      expect(prompt).not.toMatch(/\S {2}\S/);
    }
    expect(prompts[0]).toContain("- After tools run, read outputs, then next tools or final prose.");
    expect(prompts[3]).toContain("After a tool result, next call or concise final answer.");
  });

  it.each(["ask", "plan", "agent"] as const)("omits turn.end on every developer %s route", (mode) => {
    const routing = createToolRouting({
      mode,
      mcpPresent: false,
      subagents: false,
      toolCalling: "native",
      useCompactSystemPrompt: () => false,
    });
    for (const provider of providerIds) {
      expect(routing.routeToolNames(provider, "test-model")).not.toContain("turn.end");
      expect(routing.selectToolDefs(true, false, provider, "test-model")?.map(({ name }) => name)).not.toContain("turn.end");
      for (const native of [false, true]) {
        expect(routing.buildStableSystemContent(native, provider, "test-model")).not.toMatch(/turn[ .]end/i);
      }
    }
  });

  it("exposes turn.end on hacker agent/plan routes identically (prefix-stable tools) and omits it in ask mode", () => {
    const agent = createToolRouting({
      mode: "agent", identity: "hacker", mcpPresent: false, subagents: false,
      toolCalling: "native", useCompactSystemPrompt: () => false,
    });
    const plan = createToolRouting({
      mode: "plan", identity: "hacker", mcpPresent: false, subagents: false,
      toolCalling: "native", useCompactSystemPrompt: () => false,
    });
    const ask = createToolRouting({
      mode: "ask", identity: "hacker", mcpPresent: false, subagents: false,
      toolCalling: "native", useCompactSystemPrompt: () => false,
    });
    expect(agent.routeToolNames("openai", "test-model")).toContain("turn.end");
    expect(plan.routeToolNames("openai", "test-model")).toEqual(agent.routeToolNames("openai", "test-model"));
    expect(ask.routeToolNames("openai", "test-model")).not.toContain("turn.end");
  });

  it("keeps the turn.end reminder budget at 8", () => {
    expect(TURN_END_MAX_REMINDERS).toBe(8);
  });
});

describe("turn.end execution gating", () => {
  const metaPorts = (overrides: Partial<MetaToolPorts>): MetaToolPorts => ({
    wake: { wakeTurn: false, notificationId: undefined, jobId: undefined, resultRevision: undefined },
    pendingNotifications: () => [],
    matchesWakeRevision: () => false,
    isClaimed: () => false,
    unreadResponderIds: () => [],
    markRead: () => true,
    releaseClaim: () => {},
    queueResponderLedger: () => {},
    handlePlanTool: async () => ({ handled: false, ok: false, display: "", modelNote: "" }),
    askUser: async () => ({ ok: false, output: "" }),
    recordAttempt: () => {},
    showCall: () => {},
    notify: () => {},
    emitToolResult: () => {},
    writeToolOutput: () => {},
    renderPlan: () => {},
    adoptProjectRoot: () => {},
    setPendingSessionStatePlan: () => {},
    clearPlanContext: () => {},
    setTaskWork: () => {},
    ...overrides,
  });

  it("rejects cross-identity calls even when supplied manually", async () => {
    const hacker = metaPorts({ identity: "hacker", mode: "agent", sessionId: "test-hacker", handlePlanTool: async () => { throw Error("unexpected execution"); } });
    const developer = metaPorts({ identity: "developer", mode: "agent", sessionId: "test-dev" });
    expect(await runMetaTool(hacker, { name: "task.update", args: {} })).toMatchObject({ kind: "handled", result: { ok: false } });
    expect(await runMetaTool(developer, { name: "findings.add", args: {} })).toMatchObject({ kind: "handled", result: { ok: false, contextOutput: "Tool unavailable in this session." } });
    expect(await runMetaTool(hacker, { name: "findings.list", args: {} })).toMatchObject({ kind: "handled", result: { ok: true } });
  });

  const call: ToolCall = { name: "turn.end", args: { reason: "1", summary: "done" } };

  it("accepts turn.end only for the hacker identity in agent mode", async () => {
    const hacker = await runMetaTool(metaPorts({ identity: "hacker", mode: "agent", isPlanMode: false }), call);
    expect(hacker.kind === "handled" && hacker.result.ok).toBe(true);
    const developer = await runMetaTool(metaPorts({ identity: "developer", mode: "agent", isPlanMode: false }), call);
    expect(developer.kind === "handled" && developer.result.ok).toBe(false);
    expect(developer.kind === "handled" && developer.result.result.output).toContain("hacker identity");
    const ask = await runMetaTool(metaPorts({ identity: "hacker", mode: "ask", isPlanMode: false }), call);
    expect(ask.kind === "handled" && ask.result.ok).toBe(false);
    const plan = await runMetaTool(metaPorts({ identity: "hacker", mode: "agent", isPlanMode: true }), call);
    expect(plan.kind === "handled" && plan.result.ok).toBe(false);
    expect(plan.kind === "handled" && plan.result.result.output).toContain("plan.create");
  });
});

describe("turn.end final emission", () => {
  const harness = (live: ChatMessage[]) => {
    const written: string[] = [];
    let saved: ChatMessage[] = [];
    return {
      written,
      saved: () => saved,
      ports: {
        settleResponderClaims: () => {},
        releaseResponderClaims: () => {},
        liveMessages: () => live,
        diagnostics: () => false,
        writeAssistantMessage: (text: string) => { written.push(text); },
        emitEmptyAssistantMessage: () => { written.push(""); },
        emitTurnEnd: () => {},
        onMessages: (messages: ChatMessage[]) => { saved = messages; },
        onOutcome: () => {},
      },
    };
  };

  it("does not re-emit or duplicate the final answer already committed with the turn.end call", () => {
    const live: ChatMessage[] = [
      { role: "user", content: "Continue." },
      {
        role: "assistant",
        content: "Final evidence summary",
        toolCalls: [{ id: "t1", name: "turn.end", args: { reason: "1" } }],
      },
      { role: "tool", toolCallId: "t1", content: "Tool turn.end result (exit=0, ok=true):\nTurn closed" },
    ];
    const testHarness = harness(live);
    finalizeTurn(testHarness.ports, {
      answer: "Final evidence summary",
      steps: 2,
      status: "succeeded",
      remainingCriteria: [],
      reason: undefined,
      displayAnswer: "Final evidence summary",
      loopGuardStop: undefined,
      answerAlreadyEmitted: true,
    });
    expect(testHarness.written).toEqual([]);
    expect(testHarness.saved().filter(message => message.role === "assistant")).toHaveLength(1);
  });

  it("still emits the fallback answer once when no assistant text accompanied turn.end", () => {
    const testHarness = harness([{ role: "user", content: "Continue." }]);
    finalizeTurn(testHarness.ports, {
      answer: "Assessment closed",
      steps: 1,
      status: "succeeded",
      remainingCriteria: [],
      reason: undefined,
      displayAnswer: "Assessment closed",
      loopGuardStop: undefined,
    });
    expect(testHarness.written).toEqual(["Assessment closed"]);
  });
});
