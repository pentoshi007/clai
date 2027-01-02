import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolCall, ToolResult } from "../../src/types.js";
import type { OutcomeEnvelope } from "../../src/agent/outcomes.js";
import {
  accountToolOutcome,
  type OutcomeAccountingPorts,
  type OutcomeAccountingState,
} from "../../src/agent/turn/outcome-accounting.js";

interface Wiring {
  deferred: ChatMessage[];
  state: OutcomeAccountingState;
  ports: OutcomeAccountingPorts;
}

function envelope(): OutcomeEnvelope {
  return {
    schemaVersion: 1,
    outcome: {
      schemaVersion: 1,
      id: "outcome-1",
      sessionId: "session-1",
      userIntent: "verify the check",
      kind: "operation",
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
    completedOperations: [],
  };
}

function makeWiring(codingSession: boolean, hasPlan = false): Wiring {
  const deferred: ChatMessage[] = [];
  const state = {
    retryDependenciesChanged: false,
    retryEnvironmentChanged: false,
    governorState: {
      schemaVersion: 2 as const,
      steps: 0,
      evidenceTotal: 0,
      hypothesisTotal: 0,
      consecutiveNoDelta: 0,
      resourcesUsed: 0,
    },
    governorReflects: 0,
    lastGovernorReason: undefined,
  };
  const ports: OutcomeAccountingPorts = {
    outcomeState: envelope(),
    maxSteps: 40,
    codingSession,
    attemptCount: () => 2,
    moveTurn: () => undefined,
    deferMessage: (message) => deferred.push(message),
    hasPlan: () => hasPlan,
  };
  return { deferred, state, ports };
}

function runNoDelta(wiring: Wiring, step: number): void {
  accountToolOutcome(wiring.ports, wiring.state, {
    call: {
      name: "shell.exec",
      args: { command: `run the same verification script ${step}` },
    } as unknown as ToolCall,
    result: { ok: true, output: "all checks OK" },
    toolEventId: `tool-${step}`,
    artifactPath: undefined,
    dispatchedTaskId: undefined,
    probeStateKey: undefined,
  });
}

const governorNotes = (wiring: Wiring): ChatMessage[] =>
  wiring.deferred.filter((message) =>
    message.content.startsWith("PROGRESS GOVERNOR"),
  );

describe("progress governor nudges", () => {
  it("defers at most one message per distinct reflect reason", () => {
    const wiring = makeWiring(false);
    for (let step = 1; step <= 8; step += 1) runNoDelta(wiring, step);
    expect(governorNotes(wiring)).toHaveLength(2);
    expect(
      new Set(governorNotes(wiring).map((message) => message.content)).size,
    ).toBe(2);
  });

  it("escalates the second fire instead of repeating the first note", () => {
    const wiring = makeWiring(false, true);
    for (let step = 1; step <= 8; step += 1) runNoDelta(wiring, step);
    const notes = governorNotes(wiring);
    expect(notes[0]!.content).not.toContain("Update the plan");
    expect(notes[1]!.content).toContain("Update the plan");
  });

  it("gives no plan advice on the second fire when no plan exists", () => {
    const wiring = makeWiring(false);
    for (let step = 1; step <= 8; step += 1) runNoDelta(wiring, step);
    const notes = governorNotes(wiring);
    expect(notes).toHaveLength(2);
    expect(notes[1]!.content).not.toMatch(/Update the plan|task\.(?:add|update)/);
    expect(notes[1]!.content).toContain("most important unknown");
  });

  it("never overrides a user stop or continue prompt", () => {
    for (const codingSession of [false, true]) {
      const wiring = makeWiring(codingSession);
      for (let step = 1; step <= 10; step += 1) runNoDelta(wiring, step);
      for (const message of wiring.deferred) {
        expect(message.content).not.toMatch(/do not stop|keep working/i);
      }
    }
  });

  it("never fires resource budget notices for autonomous hacker or pentest sessions", () => {
    for (const variant of [
      { identity: "hacker" as const, kind: "operation" as const },
      { identity: undefined, kind: "pentest" as const },
    ]) {
      const wiring = makeWiring(false);
      wiring.ports = {
        ...wiring.ports,
        identity: variant.identity,
        attemptCount: () => 1,
        outcomeState: {
          ...wiring.ports.outcomeState,
          outcome: { ...wiring.ports.outcomeState.outcome, kind: variant.kind },
        },
      };
      for (let step = 1; step <= 250; step += 1) runNoDelta(wiring, step);
      expect(governorNotes(wiring)).toHaveLength(0);
    }
  });

  it("tells autonomous hacker sessions to pivot or park a single lead instead of stopping", () => {
    const wiring = makeWiring(false);
    wiring.ports = { ...wiring.ports, identity: "hacker" };
    for (let step = 1; step <= 30; step += 1) runNoDelta(wiring, step);
    const notes = governorNotes(wiring);
    expect(notes).toHaveLength(2);
    expect(notes.every((note) => !/stop and report/i.test(note.content))).toBe(true);
    expect(notes[0]!.content).toContain("repetitive work requires reflection");
    expect(notes[1]!.content).toContain("reopening condition");
    expect(notes[1]!.content).not.toMatch(/Update the plan|task\.(?:add|update)/);

    wiring.state.lastGovernorReason = undefined;
    wiring.state.governorReflects = 2;
    runNoDelta(wiring, 31);
    const third = governorNotes(wiring)[2]!.content;
    expect(third).toContain("Pivot to a materially different dimension");
    expect(third).not.toMatch(/stop and report/i);
  });
});
