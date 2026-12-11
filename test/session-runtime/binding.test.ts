import { describe, expect, it } from "vitest";
import type { SessionState } from "../../src/app/controllers/session-controller.js";
import { asSessionId } from "../../src/app/events/app-event.js";
import {
  runtimeSessionActive,
  runtimeSessionBusy,
  runtimeSessionEmpty,
} from "../../src/session-runtime/binding.js";

function state(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: asSessionId("session"),
    mode: "agent",
    provider: undefined,
    model: undefined,
    running: false,
    followUpMode: "steer",
    compacting: false,
    historyLength: 0,
    queued: [],
    responder: {
      mode: "off",
      running: 0,
      ready: 0,
      delivered: 0,
      archived: 0,
      failed: 0,
    },
    title: undefined,
    contextSnapshot: undefined,
    contextUsage: undefined,
    contextChip: undefined,
    ...overrides,
  };
}

describe("runtimeSessionBusy", () => {
  it("is false only for a truly idle session", () => {
    expect(runtimeSessionBusy(state())).toBe(false);
  });

  it.each([
    { running: true },
    { compacting: true },
    { queued: ["next"] },
    { responder: { ...state().responder, running: 1, mode: "listening" as const } },
    { responder: { ...state().responder, ready: 1, mode: "listening" as const } },
    { responder: { ...state().responder, delivered: 1, mode: "listening" as const } },
    { subagents: { enabled: true, running: 1, settled: 0, total: 1, pendingDelivery: 0 } },
    { subagents: { enabled: true, running: 0, settled: 1, total: 1, pendingDelivery: 1 } },
  ])("keeps active work alive for $running$compacting", (overrides) => {
    expect(runtimeSessionBusy(state(overrides as Partial<SessionState>))).toBe(true);
  });
});


describe("runtimeSessionActive", () => {
  it.each([
    { responder: { ...state().responder, ready: 1, mode: "listening" as const } },
    { responder: { ...state().responder, delivered: 1, mode: "listening" as const } },
  ])("treats responder bookkeeping as idle after the detached grace period", (overrides) => {
    expect(runtimeSessionBusy(state(overrides as Partial<SessionState>))).toBe(true);
    expect(runtimeSessionActive(state(overrides as Partial<SessionState>))).toBe(false);
  });

  it.each([
    { running: true },
    { compacting: true },
    { queued: ["next"] },
    { responder: { ...state().responder, running: 1, mode: "listening" as const } },
    { subagents: { enabled: true, running: 1, settled: 0, total: 1, pendingDelivery: 0 } },
  ])("protects live or queued user work", (overrides) => {
    expect(runtimeSessionActive(state(overrides as Partial<SessionState>))).toBe(true);
  });
});

describe("runtimeSessionEmpty", () => {
  it("is true only for an untitled idle session without messages", () => {
    expect(runtimeSessionEmpty(state(), 0)).toBe(true);
    expect(runtimeSessionEmpty(state(), 1)).toBe(false);
    expect(runtimeSessionEmpty(state({ title: "Named" }), 0)).toBe(false);
    expect(runtimeSessionEmpty(state({ running: true }), 0)).toBe(false);
    expect(runtimeSessionEmpty(state({ queued: ["next"] }), 0)).toBe(false);
  });
});
