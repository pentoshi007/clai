import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { OrchestrationStore } from "../../src/agent/subagents/orchestration-store.js";
import { createSubagentStore } from "../../src/store/subagents.js";

let root: string;
let project: string;
let manager: SubagentManager;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clai-portable-"));
  project = join(root, "project");
  mkdirSync(project);
  manager = new SubagentManager("local-parent", {
    store: createSubagentStore(join(root, "empty-history")),
    worker: async () => "Status: complete\n## Summary\nReviewed local notes.",
  });
  manager.setEnabled(true);
  manager.reconcileHackerCapacity(true);
});

afterEach(() => {
  manager.dispose();
  rmSync(root, { recursive: true, force: true });
});

function assignment() {
  return { cwd: project, title: "Review notes", prompt: "Read the saved notes only.", provider: "openai" as const, model: "test" };
}

function copiedFolder(sessionId: string) {
  const original = new OrchestrationStore(join(root, "original"));
  original.saveState({
    schemaVersion: 1, sessionId, targetDir: original.targetDir, engagementType: "pentest", phase: "complete",
    reconRevisions: 3, reviewerRounds: 1, coverageEpoch: 8, maxConcurrent: 4, activeReviewKey: "old-id:1",
    partitions: [], reviewQueue: [], findings: [], capabilities: [], deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: 1,
  });
  original.writeReport("old-id", 1, "Earlier notes");
  cpSync(original.targetDir, project, { recursive: true });
  return original;
}

it.each(["other-parent", "local-parent"])("opens copied local notes with no history from %s", async sessionId => {
  const original = copiedFolder(sessionId);
  const before = original.loadState();
  const local = new OrchestrationStore(project);
  const run = manager.start({ ...assignment(), role: "hacker_reviewer", targetDir: project });
  await manager.wait(run.id);
  expect(manager.has("old-id")).toBe(false);
  expect(manager.orchestrationState()).toMatchObject({ sessionId: "local-parent", targetDir: project, coverageEpoch: 1 });
  expect(manager.orchestrationState()?.activeReviewKey).not.toBe("old-id:1");
  expect(original.loadState()).toEqual(before);
  expect(readFileSync(join(local.runDir("old-id"), "report-a1.md"), "utf8")).toBe("Earlier notes");
});

it("records a portable ID and title for a new child without copying its prompt", async () => {
  const run = manager.start(assignment());
  await manager.wait(run.id);
  const index = join(project, ".clai-orchestration", "agents.jsonl");
  expect(existsSync(index)).toBe(true);
  expect(JSON.parse(readFileSync(index, "utf8"))).toEqual({ id: run.id, title: run.title });
});

it("restores a developer child's registry directory and repairs a missing index on restart", async () => {
  const run = manager.start(assignment());
  await manager.wait(run.id);
  manager.dispose();
  const store = new OrchestrationStore(project);
  rmSync(store.agentsPath);
  manager = new SubagentManager("local-parent", {
    store: createSubagentStore(join(root, "empty-history")),
    worker: async () => "Status: complete\n## Summary\nReviewed local notes.",
  });
  manager.setEnabled(true);
  expect(manager.has(run.id)).toBe(true);
  expect(manager.knownIndexDirs()).toContain(project);
  manager.restart(run.id, undefined, { fresh: true });
  await manager.wait(run.id);
  expect(store.readAgents()).toEqual([{ id: run.id, title: run.title }]);
});

it("loads and deduplicates subagent index blocks across compaction without breaking prefix stability", async () => {
  const { loadSubagentIndexBlock, sameOrchestrationDir, SUBAGENT_INDEX_PREFIX } = await import("../../src/agent/subagents/orchestration-store.js");
  const { prepareCompactionCandidateMessages } = await import("../../src/agent/turn/compaction-candidate.js");
  const { compactMessages, compactMessagesWithSummary } = await import("../../src/agent/context-manager.js");
  const { latestKeyedBlock, upsertSubagentIndexMessage } = await import("../../src/agent/injected-blocks.js");
  const { workerContinuation } = await import("../../src/agent/subagents/worker-compaction.js");
  const { appendFileSync } = await import("node:fs");

  const run = manager.start(assignment());
  await manager.wait(run.id);
  const store = new OrchestrationStore(project);
  store.recordAgent({ id: run.id, title: run.title });
  appendFileSync(store.agentsPath, "{not-json\n");
  const block = loadSubagentIndexBlock([project, `${project}/`])!;
  expect(block).toContain(SUBAGENT_INDEX_PREFIX);
  expect(block).toContain(run.id);
  expect(block).toContain(run.title);
  expect(block.match(new RegExp(run.id, "g"))).toHaveLength(1);
  expect(sameOrchestrationDir(project, `${project}/`)).toBe(true);
  expect(sameOrchestrationDir(project, join(root, "other"))).toBe(false);

  const messages = [
    { role: "system" as const, content: "Stable system" },
    { role: "system" as const, content: block },
    { role: "user" as const, content: "First" },
    { role: "assistant" as const, content: "Done 1" },
    { role: "user" as const, content: "Second" },
    { role: "assistant" as const, content: "Done 2" },
  ];
  const before = structuredClone(messages);
  upsertSubagentIndexMessage(messages, block);
  expect(messages).toEqual(before);

  const mech = compactMessages(messages, { budgetTokens: 0, keepRecent: 2 });
  expect(latestKeyedBlock(mech, SUBAGENT_INDEX_PREFIX)).toBe(block);

  const summarized = await compactMessagesWithSummary(messages, async () => "## Work completed\n- Reviewed.\n\n## Remaining work\n- None.", {
    budgetTokens: 0, keepRecent: 2, forceDirectSinglePass: true,
  });
  expect(latestKeyedBlock(summarized.messages, SUBAGENT_INDEX_PREFIX)).toBe(block);

  const candidate = prepareCompactionCandidateMessages({
    messages: summarized.messages,
    agentInstructionsBlock: undefined,
    subagentIndexBlock: block,
    activeSkillsBlock: undefined,
    livePlan: undefined,
    planApproved: false,
  });
  expect(candidate.filter(message => message.content === block)).toHaveLength(1);

  const instructions = "PROJECT INSTRUCTIONS\n- Keep functions short.";
  const legacy = workerContinuation({
    messages: [
      { role: "system", content: "Legacy worker system" },
      { role: "user", content: "Task" },
      { role: "assistant", content: "Progress" },
    ],
    summary: "## Active goal\nReview\n\n## Current state and next steps\n1. Finish.",
    identity: "developer",
    native: true,
    budgetTokens: 4_000,
    projectInstructions: instructions,
    subagentIndex: block,
  });
  expect(legacy.slice(0, 2)).toEqual([{ role: "system", content: "Legacy worker system" }, { role: "user", content: "Task" }]);
  expect(latestKeyedBlock(legacy, "PROJECT INSTRUCTIONS")).toBe(instructions);
  expect(latestKeyedBlock(legacy, SUBAGENT_INDEX_PREFIX)).toBe(block);

  const modern = workerContinuation({
    messages: [
      { role: "system", content: `Worker system\n\n${instructions}\n\n${block}` },
      { role: "user", content: "Task" },
      { role: "assistant", content: "Progress" },
    ],
    summary: "## Active goal\nReview\n\n## Current state and next steps\n1. Finish.",
    identity: "developer",
    native: true,
    budgetTokens: 4_000,
    projectInstructions: instructions,
    subagentIndex: block,
  });
  expect(modern.filter(message => message.role === "system" && message.content.startsWith("PROJECT INSTRUCTIONS"))).toHaveLength(0);
  expect(modern.filter(message => message.role === "system" && message.content.startsWith(SUBAGENT_INDEX_PREFIX))).toHaveLength(0);
});

const instructions = "PROJECT INSTRUCTIONS\n- Keep prefix stable.";
const index = "SUBAGENT INDEX\n- [child-1] Inspect notes";

async function runManual(blocks: readonly string[], deleted = false) {
  const { runSessionCompaction } = await import("../../src/app/controllers/session-compact-helper.js");
  const { EventSequencer } = await import("../../src/app/events/sequencer.js");
  const router = await import("../../src/llm/router.js");
  const { vi } = await import("vitest");
  const spy = vi.spyOn(router, "completeWithProvider").mockImplementation(async (request) => ({
    provider: request.provider,
    model: request.model,
    text: "## Active goal\nContinue.\n\n## Current state and next steps\n1. Proceed.",
    finishReason: "stop",
  }));
  try {
    return await runSessionCompaction({
      history: [
        { role: "system", content: "Stable system prompt" },
        ...blocks.map(content => ({ role: "system" as const, content })),
        { role: "user", content: "Turn 1 ".repeat(400) },
        { role: "assistant", content: "Reply 1 ".repeat(400) },
        { role: "user", content: "Turn 2 ".repeat(400) },
        { role: "assistant", content: "Reply 2 ".repeat(400) },
        { role: "user", content: "Latest question" },
      ],
      keepRecent: 2,
      signal: new AbortController().signal,
      agentInstructionsBlock: deleted ? undefined : instructions,
      subagentIndexBlock: deleted ? undefined : index,
      provider: "openai",
      model: "gpt-4o-mini",
      persist: false,
      compactionId: "c1",
      sequencer: new EventSequencer("manual-compact"),
      emit: () => undefined,
      isCurrent: () => true,
      commit: () => undefined,
      persistNow: async () => undefined,
    });
  } finally {
    spy.mockRestore();
  }
}

it("reports the actual size after reattaching fresh instructions and the index", async () => {
  const { estimateMessagesTokens } = await import("../../src/agent/request-accounting.js");
  const result = await runManual([]);
  expect(result.messages.filter(message => message.content === instructions)).toHaveLength(1);
  expect(result.messages.filter(message => message.content === index)).toHaveLength(1);
  expect(result.after).toBe(result.messages.length);
  expect(result.afterTokens).toBe(estimateMessagesTokens(result.messages));
});

it("honors cleared markers and removes deleted files during manual compaction", async () => {
  const { latestKeyedBlock } = await import("../../src/agent/injected-blocks.js");
  const cleared = await runManual(["PROJECT INSTRUCTIONS\n(cleared)"]);
  expect(latestKeyedBlock(cleared.messages, "PROJECT INSTRUCTIONS")).toBeUndefined();
  expect(latestKeyedBlock(cleared.messages, "SUBAGENT INDEX")).toBe(index);
  const removed = await runManual([instructions, index], true);
  expect(latestKeyedBlock(removed.messages, "PROJECT INSTRUCTIONS")).toBeUndefined();
  expect(latestKeyedBlock(removed.messages, "SUBAGENT INDEX")).toBeUndefined();
});
