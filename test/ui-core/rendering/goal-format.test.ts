import { describe, expect, it } from "vitest";
import type { GoalView } from "../../../src/app/controllers/goal-types.js";
import { formatGoalStatus, formatGoalUpdate, goalStripModel } from "../../../src/ui-core/rendering/goal-format.js";

const LONG = `first line\n\n${"a detailed requirement 🙂 ".repeat(200)}LAST_WORD`;
const active: GoalView = { id: "g", objective: "tests pass", status: "active", startedAt: 1_000, turns: 2 };

describe("goal notices", () => {
  it("leaves short conditions complete", () => {
    expect(formatGoalUpdate({ kind: "cleared", objective: "tests pass" })).toEqual({ level: "info", text: "Goal cleared: tests pass" });
  });

  it.each(["failed", "resumed", "cleared", "replaced"] as const)("shortens a long condition in a %s notice and keeps the original", (kind) => {
    const notice = formatGoalUpdate({ kind, objective: LONG, reason: kind === "failed" ? "contradiction" : undefined });
    expect(notice.text.length).toBeLessThan(400);
    expect(notice.text).not.toContain("LAST_WORD");
    expect(notice.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(notice.fullText).toContain(LONG);
    if (kind === "failed") expect(notice.text).toMatch(/…\ncontradiction$/);
  });
});

describe("goal strip", () => {
  it("shows the live state while a turn runs over deferred background work", () => {
    const waiting: GoalView = { ...active, phase: "waiting", waitingFor: ["background job"] };
    expect(goalStripModel(waiting, 6_000, false)).toMatchObject({ tone: "busy", details: ["5s", "2 turns", "waiting for background work"] });
    expect(goalStripModel(waiting, 6_000, true)).toMatchObject({ tone: "active", details: ["5s", "2 turns", "working"] });
  });

  it("freezes the timer of a restored goal and says how to continue", () => {
    expect(goalStripModel({ ...active, phase: "idle", elapsedMs: 3_000 }, 900_000, false).details)
      .toEqual(["3s", "2 turns", "/goal resume to continue"]);
  });
});

describe("goal status", () => {
  it("puts the untouched condition after the statistics", () => {
    const body = formatGoalStatus({ objective: LONG, status: "active", durationMs: 65_000, turns: 1, tokens: 1_200, lastReason: "one test fails" });
    expect(body.endsWith(`**Condition**\n\n${LONG}`)).toBe(true);
    expect(body.indexOf("one test fails")).toBeLessThan(body.indexOf("**Condition**"));
  });

  it("omits commands once the goal is achieved", () => {
    expect(formatGoalStatus({ objective: "x", status: "achieved", durationMs: 1, turns: 1, tokens: 1 })).not.toContain("/goal pause");
  });
});
