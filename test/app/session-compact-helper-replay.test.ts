import { beforeEach, describe, expect, it, vi } from "vitest";
import { MIN_CUSTOM_CONTEXT_LIMIT_TOKENS } from "../../src/llm/context-windows.js";
import type { ChatMessage } from "../../src/types.js";
import type { AnyAppEvent } from "../../src/app/events/app-event.js";
import { estimateMessagesTokens, isCompactionMemoryMessage } from "../../src/agent/context-manager.js";
import { estimateToolSchemaTokens } from "../../src/agent/request-accounting.js";

const complete = vi.fn();
const stream = vi.fn();

vi.mock("../../src/llm/router.js", () => ({
  completeWithProvider: (req: unknown, options?: unknown) =>
    complete(req, options),
  streamWithProvider: (
    req: unknown,
    onToken: (token: string) => void,
    options?: unknown,
  ) => stream(req, onToken, options),
}));

const { runSessionCompaction } = await import(
  "../../src/app/controllers/session-compact-helper.js"
);
const { EventSequencer } = await import("../../src/app/events/sequencer.js");

const SUMMARY =
  "## Work completed\n- Did the thing.\n\n## Remaining work\n- Nothing.";

function okResult() {
  return {
    text: SUMMARY,
    provider: "free",
    model: "free-1/deepseek-v4-flash-free",
    finishReason: "stop",
    usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, exact: true },
  };
}

const SNAPSHOT = {
  provider: "free" as const,
  model: "free-1/deepseek-v4-flash-free",
  temperature: 0.7,
  thinking: { enabled: true, effort: "medium" as const },
  messages: [
    { role: "system" as const, content: "stable constitution" },
    { role: "user" as const, content: "build the feature" },
    { role: "assistant" as const, content: `working on it ${"historical detail ".repeat(120).trimEnd()}` },
  ],
};

function harness(history: ChatMessage[]) {
  const committed: ChatMessage[][] = [];
  return {
    committed,
    options: {
      history,
      keepRecent: 2,
      signal: new AbortController().signal,
      provider: "free" as const,
      model: "free-1/deepseek-v4-flash-free",
      successfulRequest: SNAPSHOT,
      contextLimitTokens: 1_000_000,
      persist: false,
      compactionId: "c1",
      sequencer: new EventSequencer("sess-test" as never),
      emit: () => undefined,
      isCurrent: () => true,
      sameSession: () => true,
      commit: (result: { messages: ChatMessage[] }) => {
        committed.push(result.messages);
      },
      persistNow: async () => undefined,
    },
  };
}

describe("runSessionCompaction cache-preserving replay", () => {
  beforeEach(() => {
    complete.mockReset();
    stream.mockReset();
  });

  it("replays the last successful request prefix and appends the instruction", async () => {
    complete.mockResolvedValueOnce(okResult());
    const history: ChatMessage[] = [
      ...SNAPSHOT.messages,
      { role: "assistant", content: "done — feature built" },
      { role: "user", content: "now compact" },
    ];

    await runSessionCompaction(harness(history).options);

    expect(complete).toHaveBeenCalledTimes(1);
    const sent = complete.mock.calls[0]![0] as {
      temperature?: number;
      thinking?: unknown;
      messages: Array<{ role: string; content: string }>;
    };
    expect(sent.messages.slice(0, SNAPSHOT.messages.length)).toEqual(
      SNAPSHOT.messages,
    );
    const last = sent.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(last.content).toContain("SOURCE: the entire conversation above this message");
    expect(sent.temperature).toBe(0.7);
    expect(sent.thinking).toEqual({ enabled: true, effort: "medium" });
  });

  it.each([
    ["a technical name", "- Keep C++"],
    ["a natural label", "- Auth action: sign in"],
    ["a path ending in punctuation", "- Workspace: /tmp/test-"],
    ["inline backticks", "- The Markdown delimiter is `` ``` ``"],
    ["an empty optional section", "- Rerun the suite.\n\n## Issues and risks"],
    ["an exact diagnostic reference", "- Check `sha256_12=` and `(exit=0, ok=true)` in the receipt"],
  ])("commits a summary ending in %s without another generation", async (_label, ending) => {
    const text = `## Current state and next steps\n${ending}`;
    complete.mockResolvedValue({ ...okResult(), text });
    const { options, committed } = harness([
      ...SNAPSHOT.messages,
      { role: "assistant", content: "done — feature built" },
      { role: "user", content: "now compact" },
    ]);

    await expect(runSessionCompaction(options)).resolves.toMatchObject({ summarized: true });

    expect(complete).toHaveBeenCalledTimes(1);
    expect(committed[0]?.find(isCompactionMemoryMessage)?.content).toContain(ending.split("\n")[0]);
    expect(committed[0]?.find(isCompactionMemoryMessage)?.content).not.toContain("## Issues and risks");
  });

  it("retains literal Markdown headings inside a complete fenced example", async () => {
    const example = "````md\n```\n## Last 3 user prompts (latest first)\nLiteral fixture contents\n````";
    complete.mockResolvedValue({ ...okResult(), text: `## Context gathered\nFixture example:\n${example}` });
    const { options, committed } = harness([
      ...SNAPSHOT.messages,
      { role: "assistant", content: "done — feature built" },
      { role: "user", content: "now compact" },
    ]);

    await runSessionCompaction(options);

    expect(committed[0]?.find(isCompactionMemoryMessage)?.content).toContain(example);
  });

  it.each([
    ["an unfinished section", "## Work done\nUpdated the parser.\n## Current state and next steps", "stop", /incomplete summary.*heading/],
    ["an unclosed tilde fence", "## Work done\n~~~ts\nconst value = 1;", "stop", /incomplete summary.*fence/],
    ["a provider output limit", "## Work done\nUpdated the parser.", "max_tokens", /summary output limit/],
  ] as const)("retains the original history after %s", async (_label, text, finishReason, error) => {
    stream.mockResolvedValue({ ...okResult(), text, finishReason });
    const history: ChatMessage[] = [
      ...SNAPSHOT.messages,
      { role: "assistant", content: "done — feature built" },
      { role: "user", content: "now compact" },
    ];
    const original = structuredClone(history);
    const { options, committed } = harness(history);
    const events: AnyAppEvent[] = [];

    await expect(runSessionCompaction({
      ...options,
      persist: true,
      requestTokensBefore: 186_885,
      requestTokensBeforeMeasurement: "provider-reported",
      emit: (event) => events.push(event),
    })).rejects.toThrow(error);

    expect(stream).toHaveBeenCalledTimes(1);
    expect(committed).toEqual([]);
    expect(history).toEqual(original);
    expect(events.find((event) => event.type === "compaction-failed")).toMatchObject({
      payload: { message: expect.stringMatching(error), retainedTokens: 186_885, measurement: "provider-reported" },
    });
    expect(events.some((event) => event.type === "compaction-completed")).toBe(false);
  });

  it("appends recent research guidance after the cached prefix and commits memory without completed raw turns", async () => {
    complete.mockResolvedValueOnce(okResult());
    const history: ChatMessage[] = [
      ...SNAPSHOT.messages,
      { role: "assistant", content: "RTK fixes completed and verified." },
      { role: "user", content: "How is compaction cache-friendly? Research only." },
      { role: "assistant", content: "Keep the captured request prefix and generation settings." },
      { role: "user", content: "Is the raw recent-message tail necessary?" },
      { role: "assistant", content: "Summary-only history is fine at a completed-turn boundary." },
    ];
    const { options, committed } = harness(history);
    await runSessionCompaction(options);

    const sent = complete.mock.calls[0]![0] as { messages: ChatMessage[]; thinking: unknown };
    expect(sent.messages.slice(0, SNAPSHOT.messages.length)).toEqual(SNAPSHOT.messages);
    expect(sent.messages.slice(SNAPSHOT.messages.length, -1)).toEqual(history.slice(SNAPSHOT.messages.length));
    expect(sent.messages.at(-1)?.content).toContain("Research only.");
    expect(sent.thinking).toEqual(SNAPSHOT.thinking);
    expect(committed[0]?.every((message) => message.role === "system")).toBe(true);
    const memory = committed[0]?.find(isCompactionMemoryMessage);
    expect(memory?.content).toContain("## Last 3 user prompts (latest first)");
    expect(memory?.content).toContain("> Is the raw recent-message tail necessary?");
    expect(memory?.compaction?.recentUserPrompts).toHaveLength(3);
  });

  it("keeps restored request accounting instead of replacing it with a stale replay", async () => {
    stream.mockResolvedValueOnce(okResult());
    const successfulRequest = {
      ...SNAPSHOT,
      messages: [
        { role: "system" as const, content: "stable constitution" },
        {
          role: "user" as const,
          content: "historical user detail ".repeat(12_000),
        },
        {
          role: "assistant" as const,
          content: "historical assistant detail ".repeat(12_000),
        },
      ],
    };
    const history: ChatMessage[] = [
      ...successfulRequest.messages,
      { role: "assistant", content: "done — feature built" },
      { role: "user", content: "now compact" },
    ];
    const events: AnyAppEvent[] = [];
    const { options } = harness(history);

    await runSessionCompaction({
      ...options,
      successfulRequest,
      requestTokensBefore: 78_200,
      persist: true,
      emit: (event) => events.push(event),
    });

    const started = events.find((event) => event.type === "compaction-started");
    const completed = events.find(
      (event) => event.type === "compaction-completed",
    );
    expect(started?.payload.beforeTokens).toBe(78_200);
    expect(completed?.payload).toMatchObject({
      beforeTokens: 78_200,
      contextScope: "assembled-request",
    });
    expect(
      completed?.type === "compaction-completed"
        ? completed.payload.afterTokens
        : 78_200,
    ).toBeLessThan(78_200);
  });

  it("summarizes with a fresh request when no successful request snapshot exists", async () => {
    complete.mockResolvedValueOnce(okResult());
    const history: ChatMessage[] = [
      { role: "user", content: "first question" },
      { role: "assistant", content: `first answer ${"detail ".repeat(300).trimEnd()}` },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
      { role: "user", content: "now compact" },
    ];
    const { options, committed } = harness(history);

    await runSessionCompaction({
      ...options,
      successfulRequest: undefined,
    });

    expect(complete).toHaveBeenCalled();
    expect(committed).toHaveLength(1);
    expect(
      committed[0]!.some(
        (message) =>
          message.role === "system" &&
          message.content.includes("Session memory"),
      ),
    ).toBe(true);
  });

  it("falls back to a bounded transcript request when the replay cannot fit", async () => {
    complete.mockResolvedValueOnce(okResult());
    const successfulRequest = {
      ...SNAPSHOT,
      messages: [
        { role: "system" as const, content: "stable constitution" },
        {
          role: "user" as const,
          content: "build the feature with historical detail ".repeat(2_000),
        },
        {
          role: "assistant" as const,
          content: "working on the historical implementation ".repeat(2_000),
        },
      ],
    };
    const history: ChatMessage[] = [
      ...successfulRequest.messages,
      { role: "assistant", content: "done — feature built" },
      { role: "user", content: "now compact" },
    ];
    const { options } = harness(history);

    await runSessionCompaction({
      ...options,
      successfulRequest,
      contextLimitTokens: 24_000,
    });

    expect(complete).toHaveBeenCalledTimes(1);
    const sent = complete.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(sent.messages[0]).toEqual(successfulRequest.messages[0]);
    expect(
      sent.messages.some(
        (message) =>
          message.role === "user" &&
          message.content.includes("build the feature"),
      ),
    ).toBe(true);
  });

  it("fails closed without dispatching when no manual summary request can fit", async () => {
    const history: ChatMessage[] = [
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
      { role: "user", content: "now compact" },
    ];
    const events: AnyAppEvent[] = [];
    const { options } = harness(history);

    await expect(
      runSessionCompaction({
        ...options,
        successfulRequest: undefined,
        requestSettings: {
          provider: "free",
          model: "free-1/deepseek-v4-flash-free",
          tools: [
            {
              name: "oversized-schema",
              description: "x".repeat(50_000),
              parameters: { type: "object", properties: {} },
            },
          ],
        },
        contextLimitTokens: MIN_CUSTOM_CONTEXT_LIMIT_TOKENS,
        persist: true,
        emit: (event) => events.push(event),
      }),
    ).rejects.toThrow(/context limit.*original context retained/i);

    expect(complete).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    const failed = events.find((event) => event.type === "compaction-failed");
    expect(failed?.type).toBe("compaction-failed");
    expect(
      failed?.type === "compaction-failed" ? failed.payload.message : "",
    ).not.toMatch(/retrying/i);
  });

  it("reports retained history instead of zero when the local estimate overshoots the provider count", async () => {
    stream.mockResolvedValueOnce(okResult());
    const history: ChatMessage[] = [
      { role: "system", content: "stable constitution" },
      { role: "user", content: "historical user detail ".repeat(1500) },
      { role: "assistant", content: "historical assistant detail ".repeat(1500) },
      { role: "assistant", content: "done — feature built" },
      { role: "user", content: "now compact" },
    ];
    const events: AnyAppEvent[] = [];
    const { options, committed } = harness(history);

    await runSessionCompaction({
      ...options,
      requestTokensBefore: 500,
      persist: true,
      emit: (event) => events.push(event),
    });

    const completed = events.find(
      (event) => event.type === "compaction-completed",
    );
    expect(completed?.type).toBe("compaction-completed");
    const afterTokens =
      completed?.type === "compaction-completed"
        ? completed.payload.afterTokens
        : 0;
    expect(afterTokens).toBeGreaterThan(0);
    expect(afterTokens).toBe(estimateMessagesTokens(committed[0]!));
  });

  it("reports the retained request after compaction instead of carrying the provider count of the discarded history", async () => {
    stream.mockResolvedValueOnce(okResult());
    const systemPrompt = { role: "system" as const, content: "agent system prompt ".repeat(2_000) };
    const tools = [{ name: "fs.read", description: "read a file ".repeat(400), parameters: { type: "object", properties: { path: { type: "string" } } } }];
    const history: ChatMessage[] = [
      { role: "user", content: "screenshot review", images: [{ mediaType: "image/png", dataBase64: "", path: "/tmp/a.png" }] },
      { role: "system", content: `REQUEST CONTEXT\n${"prior turn instructions ".repeat(1_500)}` },
      { role: "assistant", content: "reviewed ".repeat(20_000) },
      { role: "system", content: `REQUEST CONTEXT\n${"prior follow-up instructions ".repeat(1_100)}` },
      { role: "user", content: "now compact" },
    ];
    const successfulRequest = { ...SNAPSHOT, messages: [systemPrompt, ...history.slice(0, -1)], tools };
    const overhead = estimateMessagesTokens([systemPrompt]) + estimateToolSchemaTokens(tools);
    const historyBefore = estimateMessagesTokens(history);
    const providerReported = (overhead + historyBefore) * 3;
    const events: AnyAppEvent[] = [];
    const { options, committed } = harness(history);

    await runSessionCompaction({
      ...options,
      successfulRequest,
      requestTokensBefore: providerReported,
      requestTokensBeforeMeasurement: "provider-reported",
      persist: true,
      emit: (event) => events.push(event),
    });

    const completed = events.find((event) => event.type === "compaction-completed");
    expect(committed[0]!.some((message) => message.content.startsWith("REQUEST CONTEXT"))).toBe(false);
    expect(completed?.type === "compaction-completed" ? completed.payload : undefined).toMatchObject({
      beforeTokens: providerReported,
      afterTokens: estimateMessagesTokens(committed[0]!) + overhead,
      contextScope: "assembled-request",
    });
  });

  it("does not carry old request totals into a history-only estimate", async () => {
    complete.mockResolvedValueOnce(okResult());
    const history: ChatMessage[] = [
      { role: "user", content: "Review the sample" },
      { role: "assistant", content: `The sample passed review. ${"notes ".repeat(400).trimEnd()}` },
      { role: "user", content: "Summarize the findings" },
      { role: "assistant", content: "All findings are resolved." },
    ];
    const result = await runSessionCompaction({
      ...harness(history).options,
      successfulRequest: undefined,
      requestTokensBefore: 200_000,
      requestTokensBeforeMeasurement: "provider-reported",
    });
    expect(result.summarized).toBe(true);
    expect(result.report).toEqual({
      beforeTokens: 200_000,
      afterTokens: estimateMessagesTokens(result.messages),
      measurement: "provider-reported",
      scope: "message-history",
    });
  });
});

it("commits a complete large memory in one streaming request without duplicating the cached prefix", async () => {
  const large = { role: "user" as const, content: "Historical evidence. ".repeat(124_000) };
  const snapshot = { ...SNAPSHOT, messages: [SNAPSHOT.messages[0]!, large, ...SNAPSHOT.messages.slice(1)] };
  const answer = { role: "assistant" as const, content: "Finished the review." };
  const { options, committed } = harness([...snapshot.messages.slice(1), answer]);
  const detail = Array.from({ length: 1_200 }, (_, index) => `- Checked module ${index} and confirmed the expected result.`);
  const summary = ["## Work done", ...detail, "## Current state and next steps", "Run the final build."].join("\n");
  stream.mockReset().mockResolvedValueOnce({ ...okResult(), text: summary });
  const result = await runSessionCompaction({
    ...options, persist: true, successfulRequest: snapshot,
    requestTokensBefore: 800_000, requestTokensBeforeMeasurement: "provider-reported",
  });
  expect(stream).toHaveBeenCalledTimes(1);
  const sent = stream.mock.calls[0]![0];
  expect(sent.maxTokens).toBe(65_536 + 8_192);
  expect(sent.messages.slice(0, -1)).toEqual([...snapshot.messages, answer]);
  expect(sent.messages.at(-1).content).toContain("a ceiling, not a target");
  expect(result.strategy).toBe("direct");
  expect(committed).toHaveLength(1);
  const memory = committed[0]!.find(isCompactionMemoryMessage)!;
  expect(memory.content).toContain(detail.at(-1));
  expect(memory.content).toContain("Run the final build.");
  expect(memory.content).not.toContain("cut short");
});
