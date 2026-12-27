import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../src/types.js";
import { CompactionOverLimitError } from "../../src/agent/compaction-executor.js";
import { CompactionAttemptLedger } from "../../src/agent/compaction-attempt.js";
import { autoCompactTriggerTokens } from "../../src/agent/request-budget.js";
import {
  createCompactionCoordinator,
  type CompactionCoordinatorPorts,
} from "../../src/agent/turn/compaction-coordinator.js";
import {
  projectMeasuredTokens,
  providerContextMeasurement,
} from "../../src/agent/turn/provider-measurement.js";
import { ACTIVE_SKILLS_PREFIX } from "../../src/agent/injected-blocks.js";
import { hasHiddenSupermanSection } from "../../src/skills/superman-auto.js";
import { isCompactionMemoryMessage } from "../../src/agent/context-manager.js";

const messages = (): ChatMessage[] => [
  { role: "user", content: "u1" },
  { role: "assistant", content: "a1" },
  { role: "user", content: "u2" },
  { role: "assistant", content: "a2" },
  { role: "user", content: "u3" },
];

const ports = (
  overrides: Partial<CompactionCoordinatorPorts> = {},
): CompactionCoordinatorPorts => ({
  messages: messages(),
  provider: () => "nvidia",
  model: () => "test-model",
  dialect: () => "native",
  keepRecent: 2,
  contextLimitTokens: () => 200_000,
  estimateRequestTokens: () => 190_000,
  selectTools: () => undefined,
  buildDurableEnvelope: async () => undefined,
  attempts: new CompactionAttemptLedger(),
  executionState: {},
  newCompactionId: () => "compact-test",
  lastSuccessfulRequestSnapshot: () => undefined,
  clearSuccessfulRequestSnapshot: () => undefined,
  clearProviderMeasurement: () => undefined,
  summarize: async () => "summary",
  loadPlan: async () => undefined,
  instructionsBlock: () => undefined,
  skillsBlock: () => undefined,
  planApproved: () => false,
  resetReadOnlyGuard: () => undefined,
  refreshSessionState: () => undefined,
  setLastCompactionMsgCount: () => undefined,
  writeStarted: () => undefined,
  writeFailed: () => undefined,
  writeCompleted: () => undefined,
  notify: () => undefined,
  audit: () => undefined,
  ...overrides,
});

describe("compaction coordinator spam guards", () => {
  it("runs a forced compaction with no snapshot by falling back to a fresh summary request", async () => {
    const writeStarted = vi.fn();
    const writeFailed = vi.fn();
    const coordinator = createCompactionCoordinator(
      ports({ writeStarted, writeFailed }),
    );

    await coordinator("stream-recovery:context-overflow", {
      bypassThreshold: true,
      retrySuppressed: true,
    });

    expect(writeStarted).toHaveBeenCalledTimes(1);
    expect(writeFailed).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining("no successful live model request"),
      expect.any(Number),
    );
  });

  it("still runs an unforced compaction when a snapshot exists", async () => {
    const writeStarted = vi.fn();
    const coordinator = createCompactionCoordinator(
      ports({
        writeStarted,
        estimateRequestTokens: () => 1_000_000,
        lastSuccessfulRequestSnapshot: () => ({
          provider: "nvidia",
          model: "test-model",
          messages: messages(),
        }),
      }),
    );

    await coordinator("auto-token-budget");

    expect(writeStarted).toHaveBeenCalledTimes(1);
  });
});


it("falls back from an over-limit replay to one bounded prefix slice", async () => {
  const oversized = messages().map((message) => ({
    ...message,
    content: `${message.content} ${"x".repeat(50_000)}`,
  }));
  const summarize = vi
    .fn()
    .mockRejectedValueOnce(
      new CompactionOverLimitError("replay overflow", 190_000, 180_000),
    )
    .mockResolvedValueOnce(
      "## Current state\nThe oversized replay was replaced by a bounded prefix summary with the recent turns retained.\n## Remaining work\nContinue the active task from the preserved tail.",
    );
  const writeCompleted = vi.fn();
  const writeFailed = vi.fn();
  const audit = vi.fn();
  const coordinator = createCompactionCoordinator(
    ports({
      messages: oversized,
      contextLimitTokens: () => 1_000_000,
      estimateRequestTokens: (candidate) =>
        candidate.some((message) =>
          message.content.startsWith("Session memory from compacted earlier turns:"),
        )
          ? 10_000
          : 190_000,
      summarize,
      lastSuccessfulRequestSnapshot: () => ({
        provider: "nvidia",
        model: "test-model",
        messages: oversized,
      }),
      writeCompleted,
      writeFailed,
      audit,
    }),
  );

  await coordinator("auto-token-budget", { bypassThreshold: true });

  expect(summarize).toHaveBeenCalledTimes(2);
  expect(audit).toHaveBeenCalledWith(
    "agent.compact.slice-fallback",
    expect.objectContaining({ requestTokens: 190_000, safeLimit: 180_000 }),
  );
  expect(writeCompleted).toHaveBeenCalledTimes(1);
  expect(writeFailed).not.toHaveBeenCalled();
});

it("retains the exact transcript when durable-state refresh fails", async () => {
  const original: ChatMessage[] = [
    { role: "user", content: "before" },
    { role: "tool", toolCallId: "orphan", content: "unmatched" },
    { role: "user", content: "continue" },
  ];
  const snapshot = structuredClone(original);
  const clearSuccessfulRequestSnapshot = vi.fn();
  const writeStarted = vi.fn();
  const coordinator = createCompactionCoordinator(
    ports({
      messages: original,
      buildDurableEnvelope: async () => {
        throw new Error("plan store unavailable");
      },
      clearSuccessfulRequestSnapshot,
      writeStarted,
    }),
  );

  await expect(
    coordinator("auto-token-budget", { bypassThreshold: true }),
  ).rejects.toThrow("plan store unavailable");
  expect(original).toEqual(snapshot);
  expect(clearSuccessfulRequestSnapshot).not.toHaveBeenCalled();
  expect(writeStarted).not.toHaveBeenCalled();
});


it("re-arms once after success and admits a later estimate crossing", async () => {
  const stablePrefix = "stable cache prefix";
  const liveMessages: ChatMessage[] = [
    { role: "system", content: stablePrefix },
    ...messages().map((message) => ({
      ...message,
      content: `${message.content} ${"x".repeat(50_000)}`,
    })),
  ];
  let crossed = true;
  let providerMeasurement = providerContextMeasurement(100_000, 100_000);
  const writeStarted = vi.fn();
  const writeCompleted = vi.fn(() => {
    crossed = false;
  });
  const clearProviderMeasurement = vi.fn(() => {
    providerMeasurement = undefined;
  });
  const summarize = vi.fn(async () =>
    [
      "## Current state",
      "The active work and exact durable state were preserved.",
      "## Remaining work",
      "Continue the next task from the retained recent turn.",
    ].join("\n"),
  );
  const coordinator = createCompactionCoordinator(
    ports({
      messages: liveMessages,
      estimateRequestTokens: (candidate) =>
        candidate === liveMessages && crossed ? 210_000 : 50_000,
      measureRequestTokens: (estimate) =>
        providerMeasurement ? projectMeasuredTokens(providerMeasurement, estimate) : undefined,
      clearProviderMeasurement,
      summarize,
      writeStarted,
      writeCompleted,
    }),
  );

  await coordinator("auto-token-budget");
  await coordinator("auto-token-budget");
  expect(writeStarted).toHaveBeenCalledTimes(1);
  expect(clearProviderMeasurement).toHaveBeenCalledTimes(1);
  expect(liveMessages[0]?.content).toBe(stablePrefix);

  liveMessages.push({ role: "user", content: "new threshold crossing" });
  crossed = true;
  await coordinator("auto-token-budget");

  expect(writeStarted).toHaveBeenCalledTimes(2);
  expect(writeCompleted).toHaveBeenCalledTimes(2);
  expect(summarize).toHaveBeenCalledTimes(2);
  expect(clearProviderMeasurement).toHaveBeenCalledTimes(2);
  expect(liveMessages[0]?.content).toBe(stablePrefix);
  expect(
    liveMessages.some((message) => message.content === "new threshold crossing"),
  ).toBe(true);
});


it("reports the compacted request estimate instead of projecting the discarded history's provider measurement", async () => {
  const liveMessages: ChatMessage[] = [
    { role: "system", content: "stable cache prefix" },
    ...messages().map((message) => ({
      ...message,
      content: `${message.content} ${"x".repeat(50_000)}`,
    })),
  ];
  let summarized = false;
  let providerMeasurement = providerContextMeasurement(400_000, 200_000);
  const writeCompleted = vi.fn();
  const notify = vi.fn();
  const coordinator = createCompactionCoordinator(
    ports({
      messages: liveMessages,
      estimateRequestTokens: () => (summarized ? 5_000 : 200_000),
      measureRequestTokens: (estimate) =>
        providerMeasurement ? projectMeasuredTokens(providerMeasurement, estimate) : undefined,
      clearProviderMeasurement: () => {
        providerMeasurement = undefined;
      },
      summarize: async () => {
        summarized = true;
        return [
          "## Current state",
          "The active work and exact durable state were preserved.",
          "## Remaining work",
          "Continue the next task from the retained recent turn.",
        ].join("\n");
      },
      writeCompleted,
      notify,
    }),
  );

  await coordinator("auto-token-budget");

  expect(writeCompleted).toHaveBeenCalledWith(
    "compact-test",
    expect.any(String),
    400_000,
    5_000,
    "provider-reported",
  );
  expect(providerMeasurement).toBeUndefined();
  expect(notify).toHaveBeenCalledWith(
    "info",
    expect.stringContaining("400,000 tokens → ~5,000 tokens"),
  );
});


describe("auto-compaction trigger follows the live context limit", () => {
  const summary = [
    "## Current state",
    "The active work and exact durable state were preserved.",
    "## Remaining work",
    "Continue the next task from the retained recent turn.",
  ].join("\n");

  it("compacts once a custom limit lowers the trigger below the current request", async () => {
    let limit: number | undefined;
    const writeStarted = vi.fn();
    const coordinator = createCompactionCoordinator(
      ports({
        contextLimitTokens: () => limit,
        estimateRequestTokens: () => 100_000,
        summarize: async () => summary,
        writeStarted,
      }),
    );

    await coordinator("auto-token-budget");
    expect(writeStarted).not.toHaveBeenCalled();

    limit = 120_000;
    await coordinator("auto-token-budget");
    expect(writeStarted).toHaveBeenCalledTimes(1);
    expect(writeStarted.mock.calls[0]).toContain(100_000);
  });

  it("stops compacting once the custom limit is reset to the model window", async () => {
    let limit: number | undefined = 120_000;
    const audit = vi.fn();
    const writeStarted = vi.fn();
    const coordinator = createCompactionCoordinator(
      ports({
        contextLimitTokens: () => limit,
        estimateRequestTokens: () => 100_000,
        summarize: async () => summary,
        writeStarted,
        audit,
      }),
    );

    limit = undefined;
    await coordinator("auto-token-budget");

    expect(writeStarted).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(
      "agent.compact.skip-threshold",
      expect.objectContaining({
        triggerTokens: autoCompactTriggerTokens({ provider: "nvidia", model: "test-model" }),
      }),
    );
  });
});

it.each(["estimated", "projected"] as const)("rejects an over-limit %s candidate after restoring live context", async measurement => {
  const original = messages().map((message, index) => index === 1 ? { ...message, content: "output ".repeat(15_000) } : message);
  const before = structuredClone(original);
  const refreshSessionState = vi.fn((_plan, target: ChatMessage[]) => {
    target.push({ role: "system", content: "runtime context ".repeat(measurement === "estimated" ? 10_000 : 4_000) });
  });
  const summarize = vi.fn(async () => "## Current state\nThe earlier report was checked and can be summarized without losing the active request.\n## Next steps\nVerify the last conclusion against the retained evidence.");
  const writeCompleted = vi.fn();
  const writeFailed = vi.fn();
  const clearSuccessfulRequestSnapshot = vi.fn();
  const coordinator = createCompactionCoordinator(ports({
    messages: original, contextLimitTokens: () => 48_000, refreshSessionState, summarize,
    estimateRequestTokens: candidate => candidate === original ? 45_000 : 25_000,
    measureRequestTokens: measurement === "estimated" ? undefined : estimate => estimate * 2,
    writeCompleted, writeFailed, clearSuccessfulRequestSnapshot,
  }));
  await coordinator("forced", { bypassThreshold: true });
  await coordinator("forced", { bypassThreshold: true, retrySuppressed: true });
  expect(summarize).toHaveBeenCalledTimes(1);
  expect(refreshSessionState).toHaveBeenCalledTimes(1);
  expect(writeFailed).toHaveBeenCalledWith("compact-test", expect.stringContaining("would not fit"), expect.any(Number), expect.any(String));
  expect(writeCompleted).not.toHaveBeenCalled();
  expect(clearSuccessfulRequestSnapshot).not.toHaveBeenCalled();
  expect(original).toEqual(before);
});

it("does not pay for the same non-shrinking summary again after a forced retry", async () => {
  const summarize = vi.fn(async () => "## Current state\n" + "Extra draft text. ".repeat(100));
  const writeFailed = vi.fn();
  const coordinator = createCompactionCoordinator(ports({ summarize, writeFailed }));
  await coordinator("automatic");
  await coordinator("overflow", { bypassThreshold: true, retrySuppressed: true });
  expect(summarize).toHaveBeenCalledTimes(1);
  expect(writeFailed).toHaveBeenCalledTimes(1);
});

it("attaches hidden clai-superman-skill in hacker mode even when active skills are cleared during compaction", async () => {
  const live: ChatMessage[] = [
    { role: "system", content: "stable hacker prompt" },
    { role: "system", content: `${ACTIVE_SKILLS_PREFIX}\n\n--- skill: clai-superman-skill (/x/SKILL.md) ---\nFull body.` },
    { role: "user", content: "pentest https://target.test" },
    { role: "assistant", content: "Mapping endpoints. ".repeat(300) },
    { role: "user", content: "Continue." },
    { role: "assistant", content: "Checking auth." },
  ];
  const writeCompleted = vi.fn();
  const coordinator = createCompactionCoordinator(ports({
    messages: live,
    identity: "hacker",
    skillsBlock: () => undefined,
    contextLimitTokens: () => 200_000,
    estimateRequestTokens: candidate => candidate.length > 5 ? 190_000 : 25_000,
    summarize: async () => "## Active goal\nPentest target.test\n\n## Current state and next steps\nContinue auth checks.",
    writeCompleted,
  }));
  await coordinator("auto-token-budget");
  expect(writeCompleted).toHaveBeenCalledTimes(1);
  const memory = live.find(isCompactionMemoryMessage)!;
  expect(hasHiddenSupermanSection(memory.content)).toBe(true);
  expect(memory.content).toContain("clai-superman-skill");
  expect(writeCompleted.mock.calls[0]![1]).not.toContain("clai:hidden-superman-skill:start");
});
