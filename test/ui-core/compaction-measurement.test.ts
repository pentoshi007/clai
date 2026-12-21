import { expect, it } from "vitest";
import type { AgentEvent } from "../../src/agent/events.js";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { TurnController } from "../../src/app/controllers/turn-controller.js";
import { asSessionId } from "../../src/app/events/app-event.js";
import { OutputSpool } from "../../src/app/events/event-buffer.js";
import { createCountingIdFactory, EventSequencer } from "../../src/app/events/sequencer.js";
import type { TokenUsage } from "../../src/types.js";
import { hydrateFromClassicTranscript } from "../../src/ui-core/state/hydrate/classic-transcript.js";
import { applyAppEvent } from "../../src/ui-core/state/transcript/apply-app-event.js";
import { serializeForHistory } from "../../src/ui-core/state/transcript-hydrate.js";
import { compactionTokenLabel, EMPTY_TRANSCRIPT_STATE, type TranscriptState } from "../../src/ui-core/state/transcript-types.js";

const compact = {
  type: "compaction-completed", id: "auto", beforeTokens: 191_804, afterTokens: 123_600,
  summary: "Condensed", measurement: "provider-reported", contextScope: "assembled-request",
} as const;
const submitted = { type: "model-submitted" } as const;
const usage = (promptTokens: number, extra?: Partial<TokenUsage>): AgentEvent => ({
  type: "token-usage", usage: { promptTokens, completionTokens: 500, totalTokens: promptTokens + 500, exact: true, ...extra },
});

async function run(events: AgentEvent[]) {
  let state = EMPTY_TRANSCRIPT_STATE;
  const controller = new TurnController({
    sequencer: new EventSequencer(asSessionId("count"), createCountingIdFactory("c-"), { now: () => 100 }),
    spool: new OutputSpool(),
    emit: event => { state = applyAppEvent(state, event); },
    agent: { async runTurn(_request, handlers) {
      const outcome = createTurnOutcome({ status: "succeeded", answer: "ok", steps: 1, remainingCriteria: [] });
      handlers.onEvent({ type: "turn-start", prompt: "go" });
      for (const event of events) handlers.onEvent(event);
      handlers.onEvent({ type: "turn-end", outcome, finalAnswer: "ok", steps: 1 });
      return outcome;
    } },
  });
  expect((await controller.run({ prompt: "go", mode: "agent" })).status).toBe("completed");
  controller.dispose();
  return state;
}

function label(state: TranscriptState, id = "auto") {
  const item = state.byId.get(`compacted-${id}`);
  if (item?.kind !== "compacted") throw new Error("missing compaction card");
  return compactionTokenLabel(item);
}

it("replaces the stale estimate with only the first resumed prompt count, including cached input, and persists it", async () => {
  const state = await run([
    compact, submitted, { ...usage(191_000), auxiliary: true },
    usage(24_750, { cachedPromptTokens: 11_000 }), submitted, usage(29_000),
  ]);
  expect(label(state)).toBe("191,804 → 24,750 tokens");
  const restored = hydrateFromClassicTranscript(serializeForHistory(state, () => ""));
  expect(label(restored.state)).toBe(label(state));
});

it("keeps before and after precision independent across successive compactions", async () => {
  const state = await run([
    { ...compact, measurement: "estimated" }, submitted, usage(27_000),
    { ...compact, id: "later" }, submitted, usage(22_000, { exact: false, promptTokensSource: "provider-ratio" }),
  ]);
  expect(label(state)).toBe("~191,804 → 27,000 tokens");
  expect(label(state, "later")).toBe("191,804 → ~22,000 tokens");
});

it.each([
  ["a missing count", submitted],
  ["an unknown count", usage(80_000, { promptTokensKnown: false })],
  ["local estimates", usage(64_000, { exact: false })],
  ["a zero count", usage(0)],
  ["a new steer", { type: "user-steer", text: "new payload" }],
] as const)("does not attribute later usage after %s", async (_case, event) => {
  const state = await run([compact, submitted, event, submitted, usage(99_000)]);
  expect(label(state)).toBe("191,804 → ~123,600 tokens");
});
