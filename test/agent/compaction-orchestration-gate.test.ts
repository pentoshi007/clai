import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, CompletionRequest } from "../../src/types.js";
import type { SubagentRun } from "../../src/agent/subagents/types.js";
import type { OutcomeEnvelope } from "../../src/agent/outcomes.js";
import { WorkLedger } from "../../src/agent/durable-envelope.js";
import { CompactionAttemptLedger } from "../../src/agent/compaction-attempt.js";
import { createCompactionServices } from "../../src/agent/turn/setup/compaction-services.js";
import type { Identity } from "../../src/identity.js";

const SUMMARY = [
  "## Active goal",
  "Continue the active task.",
  "",
  "## Current state and next steps",
  "1. Continue from the preserved state.",
].join("\n");

const { streamWithProvider } = vi.hoisted(() => ({ streamWithProvider: vi.fn() }));

vi.mock("../../src/llm/router.js", () => ({
  completeWithProvider: vi.fn(),
  streamWithProvider,
}));

const outcome: OutcomeEnvelope = {
  schemaVersion: 1,
  outcome: {
    schemaVersion: 1,
    id: "outcome-1",
    sessionId: "session-1",
    userIntent: "continue work",
    kind: "build",
    criteria: [],
    assumptions: [],
    constraints: [],
    status: "active",
    revision: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  evidence: [],
  failedHypotheses: [],
};

const historicalRun: SubagentRun = {
  id: "old-child",
  parentSessionId: "session-1",
  attempt: 1,
  status: "completed",
  title: "Earlier research",
  prompt: "Inspect earlier module",
  cwd: "/tmp",
  provider: "openai",
  model: "test",
  createdAt: 1,
  updatedAt: 2,
  events: [],
  report: "Earlier report",
  resultAcknowledged: true,
};

const history = (): ChatMessage[] => [
  { role: "system", content: "Stable system prompt" },
  { role: "user", content: "First request" },
  { role: "assistant", content: "First answer" },
  { role: "user", content: "Second request" },
  { role: "assistant", content: "Second answer" },
  { role: "user", content: "Latest request" },
];

function servicesInput(identity: Identity, orchestrationActive: boolean, messages: ChatMessage[]) {
  return {
    messages,
    identity,
    provider: () => "nvidia" as const,
    model: () => "test-model",
    dialect: () => "native" as const,
    signal: undefined,
    keepRecent: 2,
    sessionId: "session-1",
    outcome,
    ledger: new WorkLedger(),
    attempts: new CompactionAttemptLedger(),
    executionState: {},
    contextLimitTokens: () => 200_000,
    selectTools: () => undefined,
    selectToolsForResolvedDialect: () => undefined,
    loadPlan: async () => undefined,
    loadPlanStrict: async () => undefined,
    projectRoot: () => undefined,
    detectPackageManager: () => undefined,
    pendingNotifications: () => [],
    runningJobs: () => [],
    recentJobs: () => [],
    subagents: () => [historicalRun],
    orchestration: () => ({ enabled: orchestrationActive, capacity: 6, live: 0, freeSlots: 6 }),
    orchestrationActive: () => orchestrationActive,
    requestSnapshot: () => undefined,
    outputReserve: () => 4_096,
    clearRequestSnapshot: () => undefined,
    clearProviderMeasurement: () => undefined,
    instructionsBlock: () => undefined,
    skillsBlock: () => undefined,
    planApproved: () => false,
    resetReadOnlyGuard: () => undefined,
    restoreRequestContext: () => undefined,
    refreshSessionState: () => undefined,
    setLastCompactionMsgCount: () => undefined,
    writeStarted: () => undefined,
    writeFailed: () => undefined,
    writeCompleted: () => undefined,
    notify: () => undefined,
    audit: () => undefined,
  };
}

describe("compaction orchestration prompt gating", () => {
  beforeEach(() => {
    streamWithProvider.mockReset().mockImplementation(
      async (request: CompletionRequest, onToken?: (token: string) => void) => {
        onToken?.(SUMMARY);
        return { provider: request.provider, model: request.model, text: SUMMARY, finishReason: "stop" };
      },
    );
  });

  it.each(["developer", "hacker"] as const)(
    "uses the solo compaction prompt for %s when orchestration is off despite historical runs and state",
    async (identity) => {
      const messages = history();
      const services = createCompactionServices(servicesInput(identity, false, messages));
      await services.maybeAutoCompact("auto-token-budget", { bypassThreshold: true, retrySuppressed: true });

      expect(streamWithProvider).toHaveBeenCalled();
      const request = streamWithProvider.mock.calls[0]![0] as CompletionRequest;
      const prompt = String(request.messages.at(-1)?.content ?? "");
      expect(prompt).toContain("CONTEXT COMPACTION");
      expect(prompt).not.toContain("CONTEXT COMPACTION — ORCHESTRATED SESSION");
      expect(prompt).not.toContain("The main agent acts as orchestrator");
      expect(prompt).toContain("Orchestration: OFF");
    },
  );

  it.each(["developer", "hacker"] as const)(
    "uses the orchestrated compaction prompt for %s when orchestration is enabled",
    async (identity) => {
      const messages = history();
      const services = createCompactionServices(servicesInput(identity, true, messages));
      await services.maybeAutoCompact("auto-token-budget", { bypassThreshold: true, retrySuppressed: true });

      expect(streamWithProvider).toHaveBeenCalled();
      const request = streamWithProvider.mock.calls[0]![0] as CompletionRequest;
      const prompt = String(request.messages.at(-1)?.content ?? "");
      expect(prompt).toContain("CONTEXT COMPACTION — ORCHESTRATED SESSION");
      expect(prompt).toContain("Orchestration: ON");
    },
  );
});
