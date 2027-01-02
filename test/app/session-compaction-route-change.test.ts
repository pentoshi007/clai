import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentPort } from "../../src/app/ports/agent-port.js";
import type { PersistencePort } from "../../src/app/ports/persistence-port.js";
import type { ChatMessage, SuccessfulRequestSnapshot } from "../../src/types.js";
import { SessionController } from "../../src/app/controllers/session-controller.js";
import { isCompactionMemoryMessage } from "../../src/agent/context-manager.js";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import type { AnyAppEvent } from "../../src/app/events/app-event.js";

const SUMMARY = "User goals: continue the work. Work completed: inspected the project. Remaining work: verify the changes.";
const gate = vi.hoisted(() => ({ release: () => undefined as void, opened: Promise.resolve() }));
const streamed = vi.hoisted(() => ({ requests: 0 }));

vi.mock("../../src/llm/catalog-prefetch.js", () => ({ prefetchProviderCatalog: async () => {} }));
vi.mock("../../src/llm/router.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/llm/router.js")>(),
  streamWithProvider: async (_request: unknown, onToken: (text: string) => void) => {
    streamed.requests += 1;
    onToken(SUMMARY.slice(0, 20));
    await gate.opened;
    onToken(SUMMARY.slice(20));
    return { text: SUMMARY, provider: "nvidia", model: "test-model", finishReason: "stop" };
  },
}));

const persistence: PersistencePort = {
  async saveSession() {},
  async loadPlan() { return undefined; },
  async savePlan() {},
  async deletePlan() {},
};

const agent: AgentPort = {
  async runTurn() {
    return createTurnOutcome({ status: "succeeded", answer: "", steps: 1, remainingCriteria: [] });
  },
};

const HISTORY: ChatMessage[] = [
  { role: "user", content: "inspect the project" },
  { role: "assistant", content: `project inspected\n${"Archived project evidence. ".repeat(2_000)}` },
  { role: "user", content: "continue" },
  { role: "assistant", content: "changes made" },
];

function compactingSession(events: AnyAppEvent[]): SessionController {
  const session = new SessionController({ agent, persistence, emit: (event) => events.push(event), provider: "nvidia", model: "test-model" });
  session.loadHistory(HISTORY.map((message) => ({ ...message })));
  const snapshot: SuccessfulRequestSnapshot = {
    provider: "nvidia", model: "test-model",
    messages: [{ role: "system", content: "main system prompt" }, ...session.messages.slice(0, -1).map((message) => ({ ...message }))],
  };
  (session as unknown as { lastMainRequestSnapshot: SuccessfulRequestSnapshot }).lastMainRequestSnapshot = snapshot;
  return session;
}

async function untilStreaming(): Promise<void> {
  while (streamed.requests === 0) await new Promise((resolve) => setTimeout(resolve, 1));
}

const deltas = (events: readonly AnyAppEvent[]) => events.filter((event) => event.type === "compaction-delta").length;

beforeEach(() => {
  streamed.requests = 0;
  gate.opened = new Promise<void>((resolve) => { gate.release = resolve; });
});

describe("session compaction across route and effort changes", () => {
  it.each([
    ["model", (session: SessionController) => session.setModel("second-model")],
    ["provider and model", (session: SessionController) => { session.setProvider("openai"); session.setModel("gpt-4.1"); }],
    ["effort", (session: SessionController) => { session.setSessionThinking({ enabled: true, effort: "low" }); }],
  ])("commits the summary when the %s changes mid-compaction", async (_label, change) => {
    const events: AnyAppEvent[] = [];
    const session = compactingSession(events);
    const compacting = session.compact(undefined, 2);
    await untilStreaming();
    change(session);
    const before = deltas(events);
    gate.release();
    await expect(compacting).resolves.toMatchObject({ summarized: true });
    expect(deltas(events)).toBeGreaterThan(before);
    expect(events.some((event) => event.type === "compaction-completed")).toBe(true);
    expect(events.some((event) => event.type === "compaction-failed")).toBe(false);
    expect(session.messages.some(isCompactionMemoryMessage)).toBe(true);
    expect(session.getState().compacting).toBe(false);
  });

  it("still discards the summary when the history is replaced, and closes the compaction block", async () => {
    const events: AnyAppEvent[] = [];
    const session = compactingSession(events);
    const compacting = session.compact(undefined, 2);
    await untilStreaming();
    const replacement: ChatMessage[] = [{ role: "user", content: "restored question" }];
    session.restoreMessages(replacement);
    gate.release();
    await expect(compacting).rejects.toThrow("Session context changed during compaction");
    expect(session.messages).toEqual(replacement);
    expect(events.some((event) => event.type === "compaction-completed")).toBe(false);
    expect(events.some((event) => event.type === "compaction-failed")).toBe(true);
  });
});
