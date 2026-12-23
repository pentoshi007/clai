import { describe, expect, it } from "vitest";

import type { ChatMessage, SuccessfulRequestSnapshot } from "../../src/types.js";
import { buildCompactionReplayMessages } from "../../src/agent/compaction/summary-execution.js";
import { sessionAffinityIdentity, withSessionAffinity } from "../../src/llm/session-affinity.js";

const first: ChatMessage = { role: "user", content: "hello" };
const answer: ChatMessage = { role: "assistant", content: "hello" };
const last: ChatMessage = { role: "user", content: "next" };
const snapshot: SuccessfulRequestSnapshot = { provider: "openai", model: "offline", messages: [first, answer, first] };
const image = { mediaType: "image/png", dataBase64: "AAAA", path: "shot.png" };

describe("compaction replay tail alignment", () => {
  it("appends the unsent suffix once even when input messages repeat", () => {
    const history = [...snapshot.messages, first, last];
    expect(buildCompactionReplayMessages(snapshot, history, "summarize")).toEqual([
      ...history, { role: "user", content: "summarize" },
    ]);
  });

  it.each([
    { history: [first, { ...answer, content: "edited" }, first, last] },
    { history: [first, first, last] },
    { history: [first, { ...answer, reasoningBlock: { text: "changed" } }, first, last] },
    { history: [last, first, answer, first] },
    { history: [first, answer] },
  ])("rejects edited, removed or inserted input", ({ history }) => {
    expect(buildCompactionReplayMessages(snapshot, history, "summarize")).toBeUndefined();
  });

  it("rejects missing, path-only and changed media", () => {
    const withImage = { ...snapshot, messages: [{ ...first, images: [image] }, answer] };
    for (const images of [undefined, [{ ...image, dataBase64: "" }], [{ ...image, dataBase64: "BBBB" }]]) {
      expect(buildCompactionReplayMessages(withImage, [{ ...first, images }, answer, last], "summarize")).toBeUndefined();
    }
  });

  it("does not use another session's snapshot even when the input matches", () => {
    const captured = withSessionAffinity("session-a", (): SuccessfulRequestSnapshot => ({
      ...snapshot,
      lineage: { version: 1, affinity: sessionAffinityIdentity()! },
    }));
    const replay = () => buildCompactionReplayMessages(captured, captured.messages, "summarize");
    expect(withSessionAffinity("session-a", replay)).toHaveLength(4);
    expect(withSessionAffinity("session-b", replay)).toBeUndefined();
  });
});

it("preserves exact image payloads and isolates replay edits in both prefix and tail", () => {
  const images = [{ ...image, dataBase64: Buffer.alloc(128_000, 7).toString("base64") }];
  const history = [{ ...first, images }, { ...last, content: "日本語\nlast\n", images }];
  const before = JSON.stringify(history);
  const replay = buildCompactionReplayMessages({ ...snapshot, messages: history.slice(0, 1) }, history, "summarize")!;
  expect(JSON.stringify(replay.slice(0, -1))).toBe(before);
  for (const message of replay.slice(0, -1)) message.images![0]!.dataBase64 = "";
  expect(JSON.stringify(history)).toBe(before);
});
