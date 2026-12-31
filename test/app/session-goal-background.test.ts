import { describe, expect, it } from "vitest";
import {
  GOAL_BACKGROUND_RECHECK_MS,
  GOAL_CHECK_IN_MS,
  GOAL_MAX_IDLE_CHECK_INS,
  SessionGoal,
  type GoalBackgroundWork,
  type GoalTimers,
} from "../../src/app/controllers/session-goal.js";
import type { GoalUpdate } from "../../src/app/controllers/goal-types.js";
import type { GoalVerdict } from "../../src/agent/goal/goal-verdict.js";
import type { TurnResult } from "../../src/app/controllers/turn-controller.js";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { asTurnId } from "../../src/app/events/app-event.js";

const completed: TurnResult = {
  status: "completed",
  turnId: asTurnId("t"),
  outcome: createTurnOutcome({ status: "succeeded", answer: "ok", steps: 1, remainingCriteria: [] }),
  finalAnswer: "ok",
};

function harness(options: { conditionInContext?: boolean } = {}) {
  let now = 0;
  let tokens = 0;
  let busy = false;
  let background: GoalBackgroundWork = { running: [], pendingDeliveries: [] };
  const timers: { at: number; callback: () => void }[] = [];
  const prompts: string[] = [];
  const updates: GoalUpdate[] = [];
  const verdicts: GoalVerdict[] = [];
  let evaluations = 0;
  const timerPort: GoalTimers = {
    set(callback, delayMs) {
      const entry = { at: now + delayMs, callback };
      timers.push(entry);
      return () => {
        const index = timers.indexOf(entry);
        if (index >= 0) timers.splice(index, 1);
      };
    },
  };
  const goal: SessionGoal = new SessionGoal({
    now: () => now,
    mintId: () => "id",
    isBusy: () => busy,
    hasQueuedWork: () => false,
    mode: () => "agent",
    background: () => background,
    tokens: () => tokens,
    conditionInContext: () => options.conditionInContext ?? false,
    evaluate: async () => {
      evaluations += 1;
      return verdicts.shift();
    },
    runTurn: async (prompt) => {
      prompts.push(prompt);
      goal.noteTurnStarted();
      goal.noteToolCall();
      goal.handleTurnEnd(completed);
      goal.scheduleWake();
      return completed;
    },
    load: () => undefined,
    save: () => {},
    emit: (update) => updates.push(update),
    notifyState: () => {},
    idle: () => {},
    timers: timerPort,
  });
  const flush = async (): Promise<void> => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  };
  return {
    goal,
    prompts,
    updates,
    verdicts,
    timers,
    flush,
    evaluations: () => evaluations,
    setBackground: (value: GoalBackgroundWork) => { background = value; },
    setBusy: (value: boolean) => { busy = value; },
    spend: (value: number) => { tokens += value; },
    advance: async (ms: number) => {
      now += ms;
      for (const entry of timers.filter((timer) => timer.at <= now)) {
        timers.splice(timers.indexOf(entry), 1);
        entry.callback();
      }
      await flush();
    },
  };
}

describe("goal background deferral", () => {
  it.each(["blocked", "partial"] as const)("does not automatically restart after %s", async status => {
    const h = harness();
    h.setBackground({ running: ["test"], pendingDeliveries: [] });
    h.goal.set("tests pass");
    await h.flush();
    h.goal.noteUserPrompt();
    h.goal.handleTurnEnd({ ...completed, outcome: { ...completed.outcome, status } });
    h.setBackground({ running: [], pendingDeliveries: [] });
    h.goal.scheduleWake();
    await h.flush();
    expect(h.evaluations()).toBe(0);
    expect(h.prompts).toHaveLength(1);
    expect(h.goal.view()).toMatchObject({ status: "paused", resumeOnPrompt: true });
  });

  it("skips evaluation while background work runs and evaluates once it finishes", async () => {
    const h = harness();
    h.setBackground({ running: ["background job npm test"], pendingDeliveries: [] });
    h.goal.set("tests pass");
    await h.flush();
    expect(h.prompts).toHaveLength(1);
    expect(h.evaluations()).toBe(0);
    expect(h.goal.view()).toMatchObject({ phase: "waiting", waitingFor: ["background job npm test"] });
    expect(h.updates.map((update) => update.kind)).toEqual(["waiting"]);

    const delivery = Promise.withResolvers<void>();
    h.setBackground({ running: [], pendingDeliveries: [delivery.promise] });
    h.goal.scheduleWake();
    await h.flush();
    expect(h.evaluations()).toBe(0);

    h.setBackground({ running: [], pendingDeliveries: [] });
    h.verdicts.push({ kind: "met", reason: "green" });
    delivery.resolve();
    await h.flush();
    expect(h.evaluations()).toBe(1);
    expect(h.goal.view()).toBeUndefined();
    expect(h.timers).toHaveLength(0);
  });

  it.each(["pause", "clear", "interrupt"] as const)("ignores a late delivery after %s", async action => {
    const h = harness();
    h.setBackground({ running: ["build"], pendingDeliveries: [] });
    h.goal.set("green build");
    await h.flush();
    const delivery = Promise.withResolvers<void>();
    h.setBackground({ running: [], pendingDeliveries: [delivery.promise] });
    h.goal.scheduleWake();
    await h.flush();
    if (action === "interrupt") h.goal.interrupt(false);
    else h.goal[action]();
    h.setBackground({ running: [], pendingDeliveries: [] });
    delivery.resolve();
    h.goal.scheduleWake();
    await h.advance(GOAL_CHECK_IN_MS);
    expect(h.evaluations()).toBe(0);
    expect(h.goal.view()?.status).toBe(action === "clear" ? undefined : "paused");
    expect(h.timers).toHaveLength(0);
  });

  it("checks in after 30 minutes with backoff and stops after the idle cap", async () => {
    const h = harness();
    h.setBackground({ running: ["subagent research"], pendingDeliveries: [] });
    h.goal.set("research done");
    await h.flush();
    expect(h.timers.map((timer) => timer.at)).toEqual([GOAL_BACKGROUND_RECHECK_MS]);
    await h.advance(GOAL_BACKGROUND_RECHECK_MS);
    expect(h.prompts).toHaveLength(1);
    expect(h.evaluations()).toBe(0);
    await h.advance(GOAL_CHECK_IN_MS - GOAL_BACKGROUND_RECHECK_MS);
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]).toContain("Goal check-in");
    expect(h.prompts[1]).toContain("- subagent research");
    await h.advance(GOAL_CHECK_IN_MS * 2);
    await h.advance(GOAL_CHECK_IN_MS * 4);
    expect(h.prompts).toHaveLength(1 + GOAL_MAX_IDLE_CHECK_INS);
    expect(h.prompts.at(-1)).toContain("last automatic check-in");
    await h.advance(GOAL_CHECK_IN_MS * 4);
    expect(h.prompts).toHaveLength(1 + GOAL_MAX_IDLE_CHECK_INS);
    expect(h.evaluations()).toBe(0);

    h.verdicts.push({ kind: "met", reason: "results arrived" });
    h.setBackground({ running: [], pendingDeliveries: [] });
    await h.advance(GOAL_BACKGROUND_RECHECK_MS);
    expect(h.evaluations()).toBe(1);
    expect(h.goal.report()?.status).toBe("achieved");
    expect(h.timers).toHaveLength(0);
  });
});

describe("goal accounting and queued starts", () => {
  it("excludes paused time and tokens from the goal", async () => {
    const h = harness();
    h.setBackground({ running: ["job"], pendingDeliveries: [] });
    h.goal.set("tests pass");
    await h.flush();
    h.spend(100);
    await h.advance(10_000);
    h.goal.pause();
    h.spend(900);
    await h.advance(60_000);
    expect(h.goal.report()).toMatchObject({ status: "paused", durationMs: 10_000, tokens: 100 });
    h.goal.resume();
    h.spend(50);
    await h.advance(5_000);
    expect(h.goal.report()).toMatchObject({ status: "active", durationMs: 15_000, tokens: 150 });
  });

  it.each(["blocked", "partial"] as const)("starts a queued goal after unrelated work ends %s", async (status) => {
    const h = harness();
    h.setBusy(true);
    h.goal.noteUserPrompt();
    expect(h.goal.set("tests pass")).toMatchObject({ ok: true, deferred: true });
    await h.flush();
    h.goal.noteUserPrompt();
    h.goal.handleTurnEnd({ ...completed, outcome: { ...completed.outcome, status } });
    expect(h.goal.view()).toMatchObject({ status: "active" });
    expect(h.prompts).toHaveLength(0);
    h.setBusy(false);
    h.verdicts.push({ kind: "met", reason: "green" });
    h.goal.scheduleWake();
    await h.flush();
    expect(h.prompts).toHaveLength(1);
    expect(h.updates.map((update) => update.kind)).toEqual(["achieved"]);
  });

  it.each([true, false])("repeats a long condition only when the conversation lost it (in context: %s)", async (conditionInContext) => {
    const h = harness({ conditionInContext });
    const objective = `start ${"detail ".repeat(1_000)}LAST_WORD`;
    h.verdicts.push({ kind: "not_met", reason: "missing" }, { kind: "met", reason: "green" });
    h.goal.set(objective);
    await h.flush();
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[0]).toContain("LAST_WORD");
    expect(h.prompts[1]!.includes("LAST_WORD")).toBe(!conditionInContext);
  });
});
