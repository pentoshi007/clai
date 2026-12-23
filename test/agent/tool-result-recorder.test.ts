import { describe, expect, it } from "vitest";

import { createToolResultRecorder } from "../../src/agent/turn/tool-result-recorder.js";
import { toGeminiToolContents } from "../../src/llm/adapters/gemini-tools.js";
import type { ChatMessage } from "../../src/types.js";

const baseRecord = {
  id: "tool-1",
  call: { name: "fs.read", args: { path: "a.ts" } },
  result: { ok: true, output: "body", exitCode: 0 },
  contextOutput: "body",
  isPlanMode: false,
  planApproved: false,
  hasDraftPlan: false,
  productiveStep: 1,
  kindHint: "general" as const,
};

const setup = (useNativeToolHistory = false) => {
  const messages: ChatMessage[] = [];
  const deferredPostToolMessages: ChatMessage[] = [];
  const notices: Array<{ level: "info" | "warn"; text: string }> = [];
  const remindedAt = new Set<number>();
  const recorder = createToolResultRecorder({
    messages,
    useNativeToolHistory,
    deferredPostToolMessages,
    seenHashes: new Map(),
    remindedAt,
    writeNotice: (level, text) => notices.push({ level, text }),
  });
  return { messages, deferredPostToolMessages, notices, remindedAt, recorder };
};

describe("createToolResultRecorder", () => {
  it("records text-tool history with the existing result envelope", () => {
    const { messages, recorder } = setup();
    recorder.record(baseRecord);
    expect(messages).toEqual([
      {
        role: "tool",
        content: "Tool fs.read result (exit=0, ok=true):\nbody",
      },
    ]);
  });

  it("records native history with the provider tool-call id", () => {
    const { messages, recorder } = setup(true);
    recorder.record(baseRecord);
    expect(messages).toEqual([
      {
        role: "tool",
        toolCallId: "tool-1",
        name: "fs.read",
        ok: true,
        content: "Tool fs.read result (exit=0, ok=true):\nbody",
      },
    ]);
  });

  it("preserves the native wrapper name for correlated MCP results", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "mcp-call-1",
            name: "mcp.call",
            args: {
              name: "mcp.docs.lookup",
              arguments: { id: "one" },
            },
          },
        ],
      },
    ];
    const recorder = createToolResultRecorder({
      messages,
      useNativeToolHistory: true,
      deferredPostToolMessages: [],
      seenHashes: new Map(),
      remindedAt: new Set(),
      writeNotice: () => undefined,
    });

    recorder.record({
      ...baseRecord,
      id: "mcp-call-1",
      call: { name: "mcp.docs.lookup", args: { id: "one" } },
      contextOutput: "record one",
    });

    expect(messages[1]).toMatchObject({
      role: "tool",
      toolCallId: "mcp-call-1",
      name: "mcp.call",
      content: "Tool mcp.docs.lookup result (exit=0, ok=true):\nrecord one",
    });
    const contents = toGeminiToolContents(messages);
    const response = contents[1]!.parts[0] as {
      functionResponse: {
        name: string;
        id?: string;
      };
    };
    expect(response.functionResponse).toMatchObject({
      name: "mcp_call",
      id: "mcp-call-1",
    });
  });

  it("attaches one plan-mode reminder and emits its notice at the milestone", () => {
    const { messages, notices, remindedAt, recorder } = setup();
    const milestone = {
      ...baseRecord,
      isPlanMode: true,
      productiveStep: 15,
      kindHint: "coding" as const,
    };
    recorder.record(milestone);
    recorder.record(milestone);
    expect(remindedAt).toEqual(new Set([15]));
    expect(notices).toEqual([{ level: "info", text: "reminder sent · plan mode" }]);
    expect(messages[0]?.content).toContain("[plan-mode reminder · step 15]");
    expect(messages[1]?.content).not.toContain("[plan-mode reminder · step 15]");
  });

  it("collapses the second identical large body through shared dedupe state", () => {
    const messages: ChatMessage[] = [];
    const recorder = createToolResultRecorder({
      messages,
      useNativeToolHistory: false,
      deferredPostToolMessages: [],
      seenHashes: new Map(),
      remindedAt: new Set(),
      writeNotice: () => undefined,
    });
    const large = "x".repeat(500);
    const record = { ...baseRecord, contextOutput: large, result: { ...baseRecord.result, output: large } };
    recorder.record(record);
    recorder.record(record);
    expect(messages[0]?.content).toContain(large);
    expect(messages[1]?.content).toContain("[duplicate tool output");
    expect(messages[1]?.content).not.toContain(large);
  });

  it("requires the full matching read to remain in history and serves a retry in full", () => {
    const body = "line of source\n".repeat(500).trim();
    const record = { ...baseRecord, contextOutput: body, result: { ok: true, output: body } };
    const { messages, recorder: earlierTurn } = setup(true);
    const priorCall = { ...baseRecord.call, id: "prior" };
    messages.push({ role: "assistant", content: "", toolCalls: [priorCall] });
    earlierTurn.record({ ...record, id: "prior" });
    messages.push({ role: "user", content: "Check again." });
    const recorder = createToolResultRecorder({
      messages, useNativeToolHistory: true, deferredPostToolMessages: [], seenHashes: new Map(),
      remindedAt: new Set(), writeNotice: () => undefined,
    });
    recorder.record(record);
    expect(messages.at(-1)?.content).toContain("same arguments and source");
    recorder.record({ ...record, id: "retry" });
    expect(messages.at(-1)?.content).toContain(body);
    messages.splice(0, messages.length, { role: "system", content: "Compacted history" });
    recorder.record({ ...record, id: "after-compaction" });
    expect(messages.at(-1)?.content).toContain(body);
  });

  it.each([
    { path: "other.ts" },
    { path: "a.ts", offset: 2 },
  ])("keeps the full body for a different read of identical text with %j", (args) => {
    const body = "shared text ".repeat(100).trim();
    const { messages, recorder } = setup(true);
    messages.push(
      { role: "assistant", content: "", toolCalls: [{ name: "fs.read", id: "prior", args }] },
      { role: "tool", name: "fs.read", toolCallId: "prior", ok: true, content: `Tool fs.read result (exit=0, ok=true):\n${body}` },
    );
    recorder.record({ ...baseRecord, contextOutput: body, result: { ok: true, output: body } });
    expect(messages.at(-1)?.content).toContain(body);
  });

  it("defers image bytes in one internal user message after tool history", () => {
    const { deferredPostToolMessages, recorder } = setup();
    recorder.record({
      ...baseRecord,
      call: { name: "image.view", args: { path: "a.png" } },
      result: {
        ok: true,
        output: "image",
        images: [
          { mediaType: "image/png", dataBase64: "YQ==", path: "a.png" },
          { mediaType: "image/png", dataBase64: "Yg==" },
        ],
      },
    });
    expect(deferredPostToolMessages).toEqual([
      {
        role: "user",
        internal: true,
        content:
          "[image.view] The 2 images you asked to look at are attached to this message, in the order you requested them: a.png, (unnamed). Judge them from the pixels and continue the task.",
        images: [
          { mediaType: "image/png", dataBase64: "YQ==", path: "a.png" },
          { mediaType: "image/png", dataBase64: "Yg==" },
        ],
      },
    ]);
  });
});

it.each(["skill.load", "fs.read"])("restores the full %s body when compaction discarded the original", name => {
  const { messages, recorder } = setup();
  const body = "Required skill instructions. ".repeat(30);
  const record = { ...baseRecord, call: { name, args: {} }, result: { ...baseRecord.result, output: body }, contextOutput: body };
  recorder.record(record);
  messages.splice(0, messages.length, { role: "system", content: "Session memory from compacted earlier turns:\nThe skill was loaded." });
  recorder.record(record);
  expect(messages.at(-1)?.content).toContain(body);
  expect(messages.at(-1)?.content).not.toContain("duplicate tool output");
  recorder.record(record);
  expect(messages.at(-1)?.content).toContain("duplicate tool output");
});
