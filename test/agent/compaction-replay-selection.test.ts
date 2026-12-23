import { describe, expect, it } from "vitest";
import { MIN_CUSTOM_CONTEXT_LIMIT_TOKENS } from "../../src/llm/context-windows.js";
import type { SuccessfulRequestSnapshot } from "../../src/types.js";
import { selectCompactionReplaySnapshot } from "../../src/agent/turn/compaction-replay-selection.js";

const snapshot: SuccessfulRequestSnapshot = {
  provider: "nvidia",
  model: "test-model",
  messages: [
    { role: "system", content: "stable constitution" },
    { role: "user", content: "first user turn" },
    { role: "assistant", content: "first answer" },
  ],
  thinking: { enabled: true, effort: "high" },
  tools: [
    {
      name: "fs.read",
      description: "read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
      },
    },
  ],
  toolChoice: "auto",
  parallelToolCalls: true,
};

const select = (
  candidate: SuccessfulRequestSnapshot | undefined,
  contextLimitTokens: number | undefined,
  history = snapshot.messages,
) =>
  selectCompactionReplaySnapshot({
    snapshot: candidate,
    history,
    provider: "nvidia",
    model: "test-model",
    contextLimitTokens,
    durableEnvelope: "canonical durable state",
  });

describe("compaction replay selection", () => {
  it("returns the identical snapshot only when its replay fits", () => {
    const oversizedHistory = [
      ...snapshot.messages,
      { role: "assistant" as const, content: "x".repeat(50_000) },
    ];
    expect(select(snapshot, 1_000_000)).toBe(snapshot);
    expect(
      select(snapshot, MIN_CUSTOM_CONTEXT_LIMIT_TOKENS, oversizedHistory),
    ).toBeUndefined();
  });

  it("rejects absent and non-prefix snapshots", () => {
    expect(select(undefined, 1_000_000)).toBeUndefined();
    expect(
      select(snapshot, 1_000_000, [
        { role: "system", content: "different constitution" },
        ...snapshot.messages.slice(1),
      ]),
    ).toBeUndefined();
  });

  it("uses the model context window when no explicit limit is supplied", () => {
    expect(select(snapshot, undefined)).toBe(snapshot);
  });

  it("rejects a snapshot from another route even when the history is identical", () => {
    expect(select({ ...snapshot, provider: "openai" }, 1_000_000)).toBeUndefined();
    expect(select({ ...snapshot, model: "other-model" }, 1_000_000)).toBeUndefined();
  });
});

it.each(["Session memory from compacted earlier turns:\n\nPrevious work.", "PROJECT INSTRUCTIONS\nUse consistent names."])(
  "matches persisted history after the normal request's leading system prompt: %s", content => {
    const history = [{ role: "system" as const, content }, ...snapshot.messages.slice(1)];
    const captured = { ...snapshot, messages: [snapshot.messages[0]!, ...history] };
    expect(select(captured, 1_000_000, [snapshot.messages[0]!, ...history])).toBe(captured);
    expect(select(captured, 1_000_000, history)).toBeUndefined();
    expect(select(snapshot, 1_000_000, history)).toBeUndefined();
  },
);
