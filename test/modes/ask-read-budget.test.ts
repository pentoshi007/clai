import { describe, expect, it } from "vitest";
import { ASK_READ_BUDGET, AskReadBudget, budgetSkipReason } from "../../src/modes/ask-read-budget.js";

describe("ask read budget", () => {
  it("grants every call that fits and only trims what exceeds the remaining reads", () => {
    const budget = new AskReadBudget(5);
    expect(budget.take(["a", "b", "c"])).toEqual(["a", "b", "c"]);
    expect(budget.exhausted).toBe(false);
    expect(budget.take(["d", "e", "f"])).toEqual(["d", "e"]);
    expect(budget.exhausted).toBe(true);
    expect(budget.take(["g"])).toEqual([]);
  });

  it("defaults to a per-question budget of 24 reads", () => {
    const budget = new AskReadBudget();
    expect(budget.limit).toBe(ASK_READ_BUDGET);
    expect(budget.take(Array.from({ length: 30 }, (_, index) => index))).toHaveLength(24);
  });

  it("names the budget in the skip reason", () => {
    expect(budgetSkipReason("fs.read", 24)).toBe(
      "Skipped fs.read: this question's read budget of 24 read-only tool calls is used up.",
    );
  });
});
