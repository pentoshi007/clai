export const ASK_READ_BUDGET = 24;

export class AskReadBudget {
  private used = 0;

  constructor(readonly limit: number = ASK_READ_BUDGET) {}

  get exhausted(): boolean {
    return this.used >= this.limit;
  }

  take<T>(calls: readonly T[]): T[] {
    const granted = calls.slice(0, Math.max(0, this.limit - this.used));
    this.used += granted.length;
    return granted;
  }
}

export function budgetSkipReason(name: string, limit: number): string {
  return `Skipped ${name}: this question's read budget of ${limit} read-only tool calls is used up.`;
}

export function budgetFinalPrompt(limit: number): string {
  return (
    `Stop researching now: this question's read budget of ${limit} read-only tool calls is used up. ` +
    "Using only what you have already gathered above, give your final answer to the original question. Do NOT call any more tools. " +
    "Say plainly that the read budget ended the research and name anything you could not verify. " +
    "Prefer high-trust sources; only claim a page confirms a fact if that fact appears in the tool output; include 1–3 source URLs from the results above."
  );
}
