import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../src/types.js";
import type { SessionPlan } from "../../src/store/plan.js";
import {
  handleModelOnlyRound,
  type ModelOnlyRoundInput,
  type ModelOnlyRoundPorts,
} from "../../src/agent/turn/loop/model-only-rounds.js";
import { awaitsResponderWake } from "../../src/agent/turn/responder-dependency.js";
import type { BackgroundJob } from "../../src/tools/jobs.js";

const plan: SessionPlan = {
  sessionId: "session-1",
  goal: "assemble the document",
  detail: "",
  kind: "build",
  status: "in_progress",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  tasks: [
    { id: "t1", title: "Assemble blocks", state: "completed" },
    { id: "t2", title: "Cross-pass diff", state: "pending" },
  ],
};

const makePorts = (
  overrides: Partial<Pick<ModelOnlyRoundPorts, "toolsAttached">> & {
    readonly unread?: readonly string[];
  } = {},
) => {
  const messages: ChatMessage[] = [];
  const committed: string[] = [];
  const ports: ModelOnlyRoundPorts = {
    messages,
    provider: "meta",
    model: "muse-spark-1.2",
    toolsAttached: overrides.toolsAttached ?? true,
    notify: () => undefined,
    commitAssistantRetry: (text) => committed.push(text),
    recoveryUserMessage: (content) => ({ role: "user", content, internal: true }),
    unreadResponderIds: () => overrides.unread ?? [],
  };
  return { ports, messages, committed };
};

const input = (
  overrides: Partial<ModelOnlyRoundInput> = {},
): ModelOnlyRoundInput => ({
  assistantVisible: "TCP retransmits unacknowledged segments after a timeout.",
  consecutiveModelOnlyRounds: 1,
  plan: undefined,
  ...overrides,
});

describe("model-only rounds", () => {
  it.each([
    "I'll read the remaining files.",
    "Please approve the sign-in. I will wait.",
    "TCP retransmits unacknowledged segments after a timeout.",
    "Hello!",
    "I can continue if you'd like.",
  ])("proceeds directly without a turn-end check %#", (assistantVisible) => {
    for (const currentPlan of [plan, undefined]) {
      const { ports, messages, committed } = makePorts();
      expect(handleModelOnlyRound(ports, input({ assistantVisible, plan: currentPlan }))).toEqual({ kind: "proceed" });
      expect(messages).toHaveLength(0);
      expect(committed).toHaveLength(0);
    }
  });

  it("keeps unread Responder results ahead of stopping", () => {
    const { ports, messages, committed } = makePorts({ unread: ["job-1"] });
    const decision = handleModelOnlyRound(ports, input());
    expect(decision.kind).toBe("continue-round");
    expect(committed).toEqual([input().assistantVisible]);
    expect(messages.at(-1)?.content).toContain("job-1");
  });

  it("accepts the final answer and marks delivered Responder results read instead of refusing it", () => {
    const notices: string[] = [];
    const { ports, messages, committed } = makePorts({ unread: ["job-1"] });
    const accepting: ModelOnlyRoundPorts = {
      ...ports,
      notify: (_level, text) => notices.push(text),
      acceptDeliveredResponderResults: () => ["job-1"],
    };
    expect(handleModelOnlyRound(accepting, input())).toEqual({ kind: "proceed" });
    expect(messages).toHaveLength(0);
    expect(committed).toHaveLength(0);
    expect(notices.join("\n")).toContain("marked 1 delivered Responder result(s) read");
  });
});

describe("awaitsResponderWake", () => {
  const job = (overrides: Partial<BackgroundJob> = {}): BackgroundJob =>
    ({ id: "job-1", status: "running", responder: true, wakeOnCompletion: true, ...overrides }) as BackgroundJob;

  it("is true only for a running wake-enabled Responder job with an active wake lease", () => {
    expect(awaitsResponderWake([job()], true)).toBe(true);
    expect(awaitsResponderWake([job()], false)).toBe(false);
    expect(awaitsResponderWake([], true)).toBe(false);
  });

  it("ignores ordinary background jobs and Responder jobs whose wake was suppressed", () => {
    expect(awaitsResponderWake([job({ responder: false })], true)).toBe(false);
    expect(awaitsResponderWake([job({ wakeOnCompletion: false })], true)).toBe(false);
    expect(awaitsResponderWake([job({ wakeOnCompletion: undefined })], true)).toBe(true);
  });
});

it("puts the bounded stop option before pending orchestration work and leaves ordinary answers alone", () => {
  const { ports, messages } = makePorts();
  const orchestratorNudge = "Dispatch the next partition.";
  expect(handleModelOnlyRound(ports, input({ requireTurnEnd: false, orchestratorNudge })).kind).toBe("proceed");
  expect(messages).toEqual([]);
  expect(handleModelOnlyRound(ports, input({ requireTurnEnd: true, orchestratorNudge })).kind).toBe("continue-round");
  expect(messages[0]?.content).toMatch(/turn\.end.*"4".*only if.*Dispatch/i);
  const pending = makePorts({ unread: ["job-2"] });
  handleModelOnlyRound(pending.ports, input({ requireTurnEnd: true, orchestratorNudge }));
  expect(pending.messages[0]?.content).toContain("job-2");
  expect(pending.messages[0]?.content).not.toContain(orchestratorNudge);
});
