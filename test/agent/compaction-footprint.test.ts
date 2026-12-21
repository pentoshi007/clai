import { expect, it, vi } from "vitest";
import type { ChatMessage } from "../../src/types.js";
import { compactMessagesWithSummary, estimateMessagesTokens, isCompactionMemoryMessage } from "../../src/agent/context-manager.js";
import { assertValidToolProtocol } from "../../src/agent/tool-history.js";
import { executeAutomaticCompaction } from "../../src/agent/turn/automatic-compaction-execution.js";
import { RESPONDER_RESULT_LEDGER_PREFIX } from "../../src/agent/responder-context.js";
import { createReasoningArtifact } from "../../src/llm/reasoning-artifacts.js";
import { buildResponsesBody } from "../../src/llm/responses-request.js";
import { codexConfigFor } from "../../src/llm/codex-config.js";
import { accountAssembledRequest } from "../../src/agent/request-accounting.js";
import { prepareCompactionCandidateMessages } from "../../src/agent/turn/compaction-candidate.js";

const summary = "## Work done\nInspected each result, including failures.\n## Current state and next steps\nFinish the last open check.";
const latest = { role: "user", content: "Keep this active instruction verbatim." } as const;
const system = { role: "system", content: "Stable agent prefix" } as const;
const options = { budgetTokens: 0, keepRecent: 2, preserveActiveTurn: true, singleAdmission: true };

function interaction(i: number, output: string, reasoning: string): ChatMessage[] {
  const id = `read-${i}`;
  return [
    {
      role: "assistant", content: `Reading ${i}.`, reasoningBlock: { text: reasoning },
      toolCalls: [{ id, name: "fs.read", args: { path: `/source/${i}.ts` } }],
    },
    { role: "tool", content: `result-${i}: ${output} end-${i}`, toolCallId: id, ok: i !== 91 },
  ];
}

function session(output: string, reasoning: string) {
  const messages: ChatMessage[] = [system, latest];
  for (let i = 0; i < 128; i++) messages.push(...interaction(i, output, reasoning));
  return messages;
}

it("covers a replay-heavy suffix in one summary while preserving the largest fitting wire prefix", async () => {
  const history = session("visible ".repeat(60), "opaque ".repeat(800));
  const original = structuredClone(history);
  let sent: readonly ChatMessage[] = [];
  let prompt = "";
  const summarize = vi.fn(async (text, stage) => {
    sent = stage.sourceMessages;
    prompt = text;
    return summary;
  });
  const budget = 95_000;
  const result = await compactMessagesWithSummary(history, summarize, { ...options, singlePassInputBudgetTokens: budget });
  expect(summarize).toHaveBeenCalledTimes(1);
  expect(sent.length).toBeGreaterThan(40);
  expect(sent).toEqual(original.slice(0, sent.length));
  expect(estimateMessagesTokens([...sent, { role: "user", content: prompt }])).toBeLessThanOrEqual(budget);
  expect(result.afterTokens).toBeLessThan(12_000);
  expect(prompt).toContain("result-91:");
  expect(prompt).toContain("/source/91.ts");
  expect(prompt).not.toContain("opaque opaque");
  expect(prompt).not.toContain("result-0:");
  expect(result.messages.slice(-2)).toEqual(history.slice(-2));
  expect(history).toEqual(original);
  assertValidToolProtocol(result.messages);
});

it("bounds an unavoidable partial summary without deleting unsummarized results or breaking the last tool pair", async () => {
  const history = session("evidence ".repeat(600), "opaque ".repeat(500));
  const summarize = vi.fn(async () => summary);
  const result = await compactMessagesWithSummary(history, summarize, {
    ...options, forcePrefixSlice: true, singlePassInputBudgetTokens: 42_000,
  });
  expect(result.strategy).toBe("emergency_prefix_slice");
  expect(summarize).toHaveBeenCalledTimes(1);
  expect(result.afterTokens).toBeLessThan(25_000);
  const resumed = result.messages.map(message => message.content).join("\n");
  expect(resumed).toContain("/source/91.ts");
  expect(resumed).toContain("failed");
  expect(resumed).toContain("result-91:");
  expect(resumed).toContain("end-91");
  expect(result.messages.slice(-2).map(item => item.role)).toEqual(["assistant", "tool"]);
  expect(result.messages.at(-1)?.toolCallId).toBe("read-127");
  expect(result.messages).toContain(latest);
  assertValidToolProtocol(result.messages);
});

it("keeps one live prompt, one current ledger and no previous request blocks across repeated compaction", async () => {
  let messages: ChatMessage[] = [system, { role: "user", content: "Earlier task" }, latest];
  for (let i = 0; i < 3; i++) {
    messages.push(
      { role: "system", content: `${RESPONDER_RESULT_LEDGER_PREFIX}\nold-${i}` },
      { role: "system", content: "REQUEST CONTEXT\nold runtime" },
      ...interaction(i, "result", "reasoning"),
      { role: "system", content: `${RESPONDER_RESULT_LEDGER_PREFIX}\ncurrent-${i}` },
    );
    const result = await compactMessagesWithSummary(messages, async () => summary, {
      ...options, keepRecent: 5, singlePassInputBudgetTokens: 80_000,
    });
    messages = result.messages;
    const visible = messages.map(message => message.content).join("\n");
    expect(visible.split(latest.content)).toHaveLength(2);
    expect(visible).not.toContain(`old-${i}`);
    expect(visible).not.toContain("old runtime");
    expect(visible).toContain(`current-${i}`);
    expect(messages.filter(isCompactionMemoryMessage)).toHaveLength(1);
    expect(messages).toContain(latest);
    assertValidToolProtocol(messages);
  }
});

it("does not carry the full argument and replay payload of a settled large write into the next request", async () => {
  const content = "large-body".repeat(22_000);
  const messages: ChatMessage[] = [system, latest, { role: "assistant", content: "Work started." }, {
    role: "assistant", content: "Writing.", toolCalls: [{ id: "w", name: "fs.write", args: { path: "generated.ts", content } }],
  }, { role: "tool", toolCallId: "w", content: "Saved generated.ts (220000 bytes)" }];
  const result = await executeAutomaticCompaction({
    messages, provider: "codex", model: "test-model", tools: undefined, contextLimitTokens: 256_000,
    summarize: async () => summary, keepRecent: 2, forceDirectSinglePass: false, durableEnvelope: undefined,
  });
  expect(result.afterTokens).toBeLessThan(10_000);
  const text = result.messages.map(message => message.content).join("\n");
  expect(text).toContain("generated.ts");
  expect(text).toContain("220000 bytes");
  expect(messages[3]!.toolCalls![0]!.args.content).toBe(content);
  assertValidToolProtocol(result.messages);
});

it("retains instructions inside unsummarized turns, not just the ends of their prompts", async () => {
  const history = session("evidence ".repeat(600), "opaque ".repeat(500));
  const followUp: ChatMessage = {
    role: "user", content: `${"first ".repeat(100)}Keep the original filenames.${" last".repeat(100)}`,
  };
  history.splice(190, 0, followUp);
  history.splice(-2, 0, { role: "user", content: "And fix the other issue too." });
  const result = await compactMessagesWithSummary(history, async () => summary, {
    ...options, forcePrefixSlice: true, singlePassInputBudgetTokens: 42_000,
  });
  expect(result.messages.filter(message => message.content.includes("original filenames"))).toEqual([followUp]);
  expect(result.afterTokens).toBeLessThan(25_000);
});

it("shares the tail budget among parallel results, without detaching any call", async () => {
  const calls = Array.from({ length: 50 }, (_, index) => ({ id: `read-${index}`, name: "fs.read", args: { path: `${index}.ts` } }));
  const messages: ChatMessage[] = [system, latest, { role: "assistant", content: "Reading.", toolCalls: calls }];
  for (const call of calls) {
    messages.push({ role: "tool", toolCallId: call.id, content: `start-${call.id} ${"...".repeat(3000)} end-${call.id}` });
  }
  const result = await compactMessagesWithSummary(messages, async () => summary, { ...options, forceDirectSinglePass: true });
  expect(result.afterTokens).toBeLessThan(20_000);
  expect(result.messages.filter(message => message.role === "tool")).toHaveLength(calls.length);
  expect(result.messages.at(-1)?.content).toMatch(/^start-read-49[\s\S]+end-read-49$/);
  assertValidToolProtocol(result.messages);
});

const codex = codexConfigFor({ accessToken: "test-token", accountId: "test-account" });
const model = "gpt-6.1-sol";
function codexInteraction(index: number): ChatMessage[] {
  const [assistant, tool] = interaction(index, "file contents ".repeat(50), "");
  const call = assistant!.toolCalls![0]!;
  const raw = { type: "reasoning", id: `rs_${index}`, encrypted_content: `opaque-${index}:` + "ab7D".repeat(2000) };
  const artifact = createReasoningArtifact({
    kind: "encrypted", raw, provenance: { provider: "codex", model, dialect: codex.artifactDialect },
    replay: { scope: "all-history", persistence: "all-turns" },
  });
  const wireCall = { type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) };
  return [
    { role: "assistant", content: "", toolCalls: [call], reasoningArtifacts: [artifact],
      responsesReplay: { provider: "codex", model, items: [raw, wireCall] } },
    tool!,
  ];
}

it("shrinks the actual Codex continuation, including encrypted replay and live state, without changing the cached prefix", async () => {
  const instructions = "PROJECT INSTRUCTIONS\nKeep all tests green.";
  const durableEnvelope = "DURABLE WORK ENVELOPE\nRun the regression suite.";
  const prefix = { role: "system", content: "Stable system instruction. ".repeat(1000) } as const;
  const messages: ChatMessage[] = [prefix, latest, { role: "system", content: instructions }];
  for (let i = 0; i < 128; i++) messages.push(...codexInteraction(i));
  const wire = (input: ChatMessage[]) => buildResponsesBody(codex, { model, messages: input, stream: true });
  const original = wire(messages);
  const summarize = vi.fn(async (prompt, stage) => {
    expect(prompt).toContain("result-91:");
    expect(prompt).not.toContain("opaque-");
    expect(stage.sourceMessages.length).toBeGreaterThan(20);
    expect(stage.sourceMessages.every((item: ChatMessage, index: number) => item === messages[index])).toBe(true);
    return summary;
  });
  const result = await executeAutomaticCompaction({
    messages, provider: "codex", model, contextLimitTokens: 180_000, keepRecent: 2,
    forceDirectSinglePass: false, summarize, tools: undefined, durableEnvelope,
  });
  const candidate = prepareCompactionCandidateMessages({
    messages: result.messages, agentInstructionsBlock: instructions, activeSkillsBlock: "ACTIVE SKILLS\nExample",
    livePlan: undefined, planApproved: false,
  });
  const after = wire(candidate);
  const { plan, accounting } = accountAssembledRequest({ provider: "codex", model, messages: candidate, stream: true });
  expect(summarize).toHaveBeenCalledTimes(1);
  expect(original).toContain("opaque-91:");
  expect(after).not.toContain("opaque-91:");
  expect(after).toContain("opaque-127:");
  expect(after.length).toBeLessThan(original.length / 10);
  expect(plan.replay.decisions.filter(entry => entry.decision.action === "replayed")).toHaveLength(1);
  expect(accounting.artifactTokens).toBeGreaterThan(2_000);
  expect(accounting.rawRequestTokens).toBeLessThan(16_000);
  expect(wire(messages)).toBe(original);
  for (const text of [latest.content, "Keep all tests green.", "DURABLE WORK ENVELOPE", "ACTIVE SKILLS"]) {
    expect(after.split(text)).toHaveLength(2);
  }
  assertValidToolProtocol(candidate);
});
