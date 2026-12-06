import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it } from "vitest";
import { OperationUsageRecorder, recordGenerationAttemptOutcome, runGenerationAttempt } from "../../src/llm/operation-usage.js";

it.each(["success", "failure", "cancelled"] as const)("detaches inherited callbacks after %s", async outcome => {
  const recorder = new OperationUsageRecorder();
  const controller = new AbortController();
  let inherited: ReturnType<typeof AsyncLocalStorage.snapshot>;
  const attempt = runGenerationAttempt({ messages: [], signal: controller.signal, attemptUsage: recorder }, {
    provider: "openai", model: "fixture", mode: "stream", reason: "initial",
  }, async () => {
    inherited = AsyncLocalStorage.snapshot();
    inherited(() => recordGenerationAttemptOutcome(outcome));
    if (outcome === "cancelled") controller.abort();
    if (outcome !== "success") throw new Error(outcome);
    return { provider: "openai", model: "fixture", text: "done" };
  });
  if (outcome === "success") await attempt;
  else await expect(attempt).rejects.toThrow(outcome);
  inherited!(() => recordGenerationAttemptOutcome("success"));
  expect(recorder.snapshot().attempts.map(attempt => attempt.outcome)).toEqual([outcome]);
});
