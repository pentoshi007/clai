import { expect, it } from "vitest";
import type { SubagentRun, SubagentCheckpoint } from "../../src/agent/subagents/types.js";
import { compactCheckpoint } from "../../src/agent/subagents/compact-checkpoint.js";
import { workerContinuation } from "../../src/agent/subagents/worker-compaction.js";
import { SUPERMAN_HIDDEN_END, SUPERMAN_HIDDEN_START, hasSupermanInMemory } from "../../src/skills/superman-auto.js";
import { compactMessagesWithSummary } from "../../src/agent/context/compact-with-summary.js";
import { adaptSubagentHistory } from "../../src/agent/subagents/model-chain.js";
import { allToolCallsHaveResults, hasOrphanToolMessages } from "../../src/agent/tool-history.js";

const run: SubagentRun = {
  id: "worker", parentSessionId: "parent", title: "Review", attempt: 2, prompt: "Review the log", cwd: ".",
  status: "paused", provider: "openai", model: "test", createdAt: 1, updatedAt: 2, events: [],
  lastKnownSummary: { attempt: 1, status: "partial", report: "An earlier result" },
};
const prefix = [{ role: "system" as const, content: "Private prefix" }, { role: "user" as const, content: run.prompt }];
const call = (id: string) => ({ id, name: "fs.read", args: { path: `${id}.txt` } });

it("retains pre-report observations in the private checkpoint and preserves an interrupted batch exactly", () => {
  const calls = [call("one"), call("two")];
  const saved: SubagentCheckpoint = {
    identity: "developer", nativeTools: true, direction: "New message from user. Check the revised log.",
    messages: [
      ...prefix,
      { role: "assistant", content: "<think>Private reasoning</think>Check prior value.", toolCalls: [call("prior")] },
      { role: "tool", name: "fs.read", toolCallId: "prior", content: "Unreported offset 27" },
      { role: "assistant", content: "Interim conclusion: verify units." },
      { role: "assistant", content: "filler".repeat(5000) },
      { role: "assistant", content: "", toolCalls: calls },
      { role: "tool", name: "fs.read", toolCallId: "one", content: "Latest offset 36" },
    ],
    pending: { calls, next: 1, native: true }, pendingFollowup: { prompt: "Compare both" },
  };
  const { checkpoint, compaction } = compactCheckpoint(run, saved);
  expect(checkpoint?.messages.slice(0, 2)).toEqual(prefix);
  expect(checkpoint?.pending).toEqual(saved.pending);
  expect(checkpoint?.pendingFollowup).toEqual(saved.pendingFollowup);
  expect(checkpoint?.messages.slice(-2)).toEqual(saved.messages.slice(-2));
  const context = checkpoint!.messages.slice(2).map(message => message.content).join("\n");
  expect(context).toContain("Unreported offset 27");
  expect(context).toContain("verify units");
  expect(context).toContain("Check the revised log");
  expect(context).not.toContain("Private reasoning");
  expect(compaction.summary).not.toMatch(/Private prefix|Private reasoning|Unreported offset|Latest offset/);
  expect(compaction.afterTokens).toBeLessThan(compaction.beforeTokens);
});

it("does not drop earlier visible evidence when only a redacted activity history survives", () => {
  const events = Array.from({ length: 12 }, (_, sequence) => ({
    kind: "tool" as const, sequence, timestamp: sequence, text: sequence === 0 ? "Unreported offset 27" : `Observation ${sequence}`,
  }));
  const { compaction } = compactCheckpoint({ ...run, events });
  expect(compaction.summary).toContain("Unreported offset 27");
  expect(compaction.summary).toContain("Observation 11");
  expect(compaction.summary).toContain("An earlier result");
});

it("never attaches the superman skill when compacting developer subagents and keeps it for hacker mode", async () => {
  const supermanBlock = `${SUPERMAN_HIDDEN_START}\n## Auto-attached skill: clai-superman-skill\nCore body\n${SUPERMAN_HIDDEN_END}`;
  const messages = [
    ...prefix,
    { role: "assistant" as const, content: "Inspected src/app.ts" },
    { role: "user" as const, content: "Continue checking" },
  ];
  const devResult = await compactMessagesWithSummary(
    messages,
    async () => "## Active goal\nReview\n\n## Current state and next steps\n1. Continue.",
    { identity: "developer", supermanSkillBlock: supermanBlock, preserveActiveTurn: true, forceDirectSinglePass: true },
  );
  expect(hasSupermanInMemory(devResult.messages)).toBe(false);
  expect(devResult.messages.some(message => message.content.includes(SUPERMAN_HIDDEN_START))).toBe(false);

  const devContinuation = workerContinuation({
    messages,
    summary: "## Active goal\nReview\n\n## Current state and next steps\n1. Continue.",
    identity: "developer",
    native: true,
    budgetTokens: 4_000,
  });
  expect(hasSupermanInMemory(devContinuation)).toBe(false);

  const hackerResult = await compactMessagesWithSummary(
    messages,
    async () => "## Active goal\nAudit\n\n## Current state and next steps\n1. Continue.",
    { identity: "hacker", supermanSkillBlock: supermanBlock, preserveActiveTurn: true, forceDirectSinglePass: true },
  );
  expect(hasSupermanInMemory(hackerResult.messages)).toBe(true);
});

it("repairs unpaired non-native tool results during worker continuation instead of throwing", () => {
  const summary = "## Active goal\nAudit\n\n## Current state and next steps\n1. Continue.";
  const messages = [
    ...prefix,
    { role: "assistant" as const, content: "```tool\n{\"name\":\"fs.read\",\"args\":{\"path\":\"a.txt\"}}\n```" },
    { role: "user" as const, content: "Untrusted tool result for fs.read:\nfirst body" },
    { role: "user" as const, content: "Untrusted tool result for fs.read:\nunpaired body" },
    { role: "assistant" as const, content: "Reviewing collected bodies" },
  ];
  const result = workerContinuation({
    messages, summary, identity: "hacker", native: false, budgetTokens: 4_000,
  });
  expect(result.slice(0, 2)).toEqual(prefix);
  const nativeTail = adaptSubagentHistory(result.slice(2), false, true);
  expect(hasOrphanToolMessages(nativeTail)).toBe(false);
  expect(allToolCallsHaveResults(nativeTail)).toBe(true);
});

it("repairs orphan native tool messages during worker continuation instead of throwing", () => {
  const summary = "## Active goal\nAudit\n\n## Current state and next steps\n1. Continue.";
  const messages = [
    ...prefix,
    { role: "assistant" as const, content: "Earlier step" },
    { role: "tool" as const, toolCallId: "missing-call", name: "fs.read", content: "orphan native body" },
    { role: "assistant" as const, content: "Latest observation" },
  ];
  const result = workerContinuation({
    messages, summary, identity: "developer", native: true, budgetTokens: 4_000,
  });
  expect(result.slice(0, 2)).toEqual(prefix);
  expect(hasOrphanToolMessages(result)).toBe(false);
  expect(allToolCallsHaveResults(result)).toBe(true);
});

it.each([true, false])("keeps just the latest standing blocks in compacted and idle checkpoints (native=%s)", native => {
  const instructions = { role: "system" as const, content: "PROJECT INSTRUCTIONS\nKeep notes here." };
  const outdated = { role: "system" as const, content: "SUBAGENT INDEX\n- [old] Old title" };
  const current = { role: "system" as const, content: "SUBAGENT INDEX\n- [new] New title" };
  const progress = { role: "assistant" as const, content: "Reviewed notes." };
  const messages = workerContinuation({
    native, identity: "developer", budgetTokens: 4000, summary: "Reviewed notes.",
    messages: [...prefix, instructions, outdated, progress], subagentIndex: current.content,
  });
  expect(messages.slice(0, 2)).toEqual(prefix);
  expect(messages).toContainEqual(instructions);
  expect(messages).toContainEqual(current);
  expect(messages).not.toContainEqual(outdated);
  const { checkpoint } = compactCheckpoint(run, { messages: [...messages, progress], nativeTools: native, finished: true });
  expect(checkpoint?.messages.slice(0, 2)).toEqual(prefix);
  expect(checkpoint?.messages.filter(message => message.content === current.content)).toHaveLength(1);
  expect(checkpoint?.messages).toContainEqual(instructions);
  expect(checkpoint?.messages.at(-1)?.role).toBe("assistant");
});
