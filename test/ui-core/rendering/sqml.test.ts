import { describe, expect, it } from "vitest";
import {
  parseAllToolCalls,
  parseToolCall,
  recognizeBareToolJson,
  stripSentinelTokens,
  textBeforeToolCall,
} from "../../../src/agent/tool-call-parser.js";
import { asSessionId, asTurnId } from "../../../src/app/events/app-event.js";
import { createCountingIdFactory, EventSequencer } from "../../../src/app/events/sequencer.js";
import { EMPTY_STRIP_STREAM, pushStripChunk } from "../../../src/ui-core/rendering/incremental-strip.js";
import { isToolFenceOnlyText, stripToolCallSurfaces } from "../../../src/ui-core/rendering/strip-tool-surfaces.js";
import { liveThinkingDisplay, liveThinkingFull } from "../../../src/ui-core/rendering/thinking-tail.js";
import { hydrateFromClassicTranscript, hydrateFromMessages } from "../../../src/ui-core/state/transcript-hydrate.js";
import { applyAppEvent } from "../../../src/ui-core/state/transcript-reducer.js";
import { EMPTY_TRANSCRIPT_STATE, transcriptItems } from "../../../src/ui-core/state/transcript-types.js";

const close = "</|SQML| calls>";
const malformed = [
  '</|SQML| name="shell.exec">',
  '<parameter name="command">printf "example"\n</parameter>',
  '<parameter name="timeoutMs">1000</|SQML| parameter>',
  "</invoke>",
  close,
].join("\n");
const wrapped = '<|SQML| calls><invoke name="fs.read"><parameter name="path">guide.txt</parameter></invoke></|SQML| calls>';
const nested = '<|SQML| invoke name="fs.read"><tool_call>{"name":"fs.read","args":{"path":"guide.txt"}}</tool_call>private</|SQML| invoke>';

describe("SubQ SQML transcript filtering", () => {
  it.each([
    malformed,
    malformed.replace('exec">', 'exec"'),
    wrapped,
    nested,
    close + close,
    wrapped.replaceAll("|", "｜"),
    wrapped + malformed + nested,
  ])(
    "keeps prose on both sides and hides every streamed fragment %#",
    (markup) => {
      const source = "Before." + markup + " After.";
      const expected = "Before. After.";
      expect(isToolFenceOnlyText(markup)).toBe(true);
      expect(stripToolCallSurfaces(source)).toBe(expected);
      expect(stripSentinelTokens(source)).toBe(expected);
      expect(liveThinkingDisplay(source)).toBe(expected);
      expect(liveThinkingFull(source)).toBe(expected);
      for (const size of [1, 7, 64]) {
        let stream = EMPTY_STRIP_STREAM;
        for (let i = 0; i < source.length; i += size) {
          const pushed = pushStripChunk(stream, source.slice(i, i + size));
          expect(expected.startsWith(pushed.text)).toBe(true);
          stream = pushed.stream;
        }
        expect(stream.text).toBe(expected);
      }
    },
  );

  it("drops a cut-off call without retaining its arguments or treating them as calls", () => {
    const text = 'Reading.\n</|SQML| name="fs.read"><parameter name="path">';
    const truncated = text + nested;
    expect(stripToolCallSurfaces(truncated)).toBe("Reading.\n");
    expect(textBeforeToolCall(truncated)).toBe("Reading.");
    expect(stripSentinelTokens(truncated)).toBe("Reading.");
    expect(parseToolCall(nested)).toBeUndefined();
    expect(parseAllToolCalls(nested)).toEqual([]);
    expect(recognizeBareToolJson(text + '\n```json\n{"path":"guide.txt"}\n```')).toBeUndefined();
    const open = pushStripChunk(EMPTY_STRIP_STREAM, text);
    const body = pushStripChunk(open.stream, "private".repeat(20_000));
    expect(body.text).toBe("Reading.\n");
    expect(body.stream.rawTail.length).toBeLessThan(128);
    const end = pushStripChunk(body.stream, "</parameter></invoke>" + close + "Done.");
    expect(end.text).toBe("Reading.\nDone.");
    expect(end.stream.clean).toBe(true);
  });

  it("keeps reasoning and answer streams independent through interruption and finalization", () => {
    const seq = new EventSequencer(asSessionId("sqml"), createCountingIdFactory("s-"));
    const turn = asTurnId("turn");
    let state = EMPTY_TRANSCRIPT_STATE;
    for (const text of "Checking." + malformed) {
      state = applyAppEvent(state, seq.build("thinking-delta", { text }, turn));
      const item = transcriptItems(state)[0];
      expect(item?.kind === "thinking" && "Checking.".startsWith(item.content)).toBe(true);
    }
    state = applyAppEvent(state, seq.build("thinking-block", { content: "Checking." + malformed }, turn));
    state = applyAppEvent(state, seq.build("assistant-delta", { text: close }, turn));
    state = applyAppEvent(state, seq.build("assistant-message", { messageId: seq.ids.message(), text: close }, turn));
    state = applyAppEvent(state, seq.build("assistant-delta", { text: "Reading." + malformed.slice(0, -20) }, turn));
    state = applyAppEvent(state, seq.build("turn-aborted", {}, turn));
    expect(transcriptItems(state)).toMatchObject([
      { kind: "thinking", content: "Checking.", streaming: false },
      { kind: "assistant", text: "Reading.", streaming: false },
      { kind: "notice", text: "Turn aborted." },
    ]);
    expect(state.assistantStripStreams.size).toBe(0);
    expect(state.pendingThinkingSqml).toBeUndefined();
  });

  it("leaves ordinary XML and prose alone", () => {
    const text = 'SQML example <invoke name="example"><parameter>hello</parameter></invoke>, <turn_end> and a < b.';
    expect(stripToolCallSurfaces(text)).toBe(text);
    expect(stripSentinelTokens(text)).toBe(text);
  });

  it("distinguishes JSON string data from SQML surrounding a tool envelope", () => {
    const call = { name: "fs.write", args: { path: "sample.txt", content: wrapped } };
    const json = JSON.stringify(call);
    const fence = "```tool\n" + json + "\n```";
    expect(parseToolCall(fence, { strict: true })).toEqual(call);
    expect(parseAllToolCalls("Writing.\n" + fence)).toEqual([call]);
    expect(recognizeBareToolJson(json)?.call).toEqual(call);
    const hidden = "<|SQML| calls>" + fence + close;
    expect(parseToolCall(hidden)).toBeUndefined();
    expect(parseAllToolCalls(hidden)).toEqual([]);
    expect(parseAllToolCalls(wrapped + fence)).toEqual([]);
  });

  it.each(["invoke", "parameter", "calls"])("tracks oversized %s openers and closers with bounded state", (kind) => {
    const chunks = ['Before.<|SQML| ' + kind + ' name="' + "x".repeat(600), '">body</|SQML| ' + kind + " ".repeat(600), "> After."];
    let stream = EMPTY_STRIP_STREAM;
    for (const chunk of chunks) {
      const next = pushStripChunk(stream, chunk);
      expect("Before. After.".startsWith(next.text)).toBe(true);
      expect(next.stream.sqml?.pending.length ?? 0).toBeLessThanOrEqual(256);
      stream = next.stream;
    }
    expect(stream.text).toBe("Before. After.");
    expect(stripToolCallSurfaces(chunks.join(""))).toBe(stream.text);
  });

  it("omits empty reasoning rows while retaining private token counts", () => {
    const seq = new EventSequencer(asSessionId("sqml"), createCountingIdFactory("s-"));
    const turn = asTurnId("turn");
    let state = applyAppEvent(EMPTY_TRANSCRIPT_STATE, seq.build("thinking-delta", { text: wrapped }, turn));
    state = applyAppEvent(state, seq.build("thinking-block", { content: wrapped }, turn));
    state = applyAppEvent(state, seq.build("thinking-block", { content: wrapped, beforeOutput: { afterSequence: 0 } }, turn));
    expect(transcriptItems(state)).toEqual([]);
    state = applyAppEvent(state, seq.build("thinking-block", {
      content: wrapped, beforeOutput: { afterSequence: 0, privateReasoningTokens: 12 },
    }, turn));
    const expected = [{ kind: "thinking", content: "", privateReasoningTokens: 12 }];
    expect(transcriptItems(state)).toMatchObject(expected);
    const restored = hydrateFromClassicTranscript([
      { kind: "thinking", id: "a", done: true, content: wrapped },
      { kind: "thinking", id: "b", done: true, content: wrapped, privateReasoningTokens: 12 },
    ]);
    expect(transcriptItems(restored.state)).toMatchObject(expected);
  });

  it.each([["x <", "x <"], ["x </|SQ", "x "], ['x <|SQML| invoke name="fs.read">private <', "x "]])(
    "preserves ordinary interrupted reasoning only %#",
    (text, expected) => {
      const seq = new EventSequencer(asSessionId("sqml"), createCountingIdFactory("s-"));
      const turn = asTurnId("turn");
      const streaming = applyAppEvent(EMPTY_TRANSCRIPT_STATE, seq.build("thinking-delta", { text }, turn));
      const state = applyAppEvent(streaming, seq.build("turn-aborted", {}, turn));
      expect(transcriptItems(state)[0]).toMatchObject({ kind: "thinking", content: expected, streaming: false });
    },
  );

  it.each([
    ['<turn_end reason="completed" answer="Checked the guide.\nNo changes needed." />', "Checked the guide.\nNo changes needed."],
    ["<turn_end answer='A &amp; B &gt; C &quot;ok&quot;' reason='answered'/>", 'A & B > C "ok"'],
    ['Done.\n<turn_end reason="completed" answer="Done." />', "Done."],
    ['<turn_end reason="completed" />\nDone.', "Done."],
    ['One.\n<turn_end reason="completed" />\nTwo.', "One.\nTwo."],
    ['\\<turn_end reason="completed" answer="Done." />', "Done."],
    ['<turn_end reason="completed" answer="2 > 1" />', "2 > 1"],
    ['<turn_end reason="completed" answer="cut off', ""],
  ])("shows only the final answer for a turn_end tag %#", (raw, expected) => {
    expect(stripToolCallSurfaces(raw)).toBe(expected);
    expect(stripSentinelTokens(raw)).toBe(expected);
    let stream = EMPTY_STRIP_STREAM;
    for (const token of raw) {
      const next = pushStripChunk(stream, token);
      expect(next.text).not.toMatch(/<|turn_end|reason=|answer=|\/>/);
      stream = next.stream;
    }
    expect(stream.text).toBe(expected);
    const { state } = hydrateFromMessages([{ role: "assistant", content: raw }]);
    expect(transcriptItems(state)).toMatchObject(expected ? [{ kind: "assistant", text: expected }] : []);
  });

  it("keeps quoted examples and never parses an embedded answer as a tool request", () => {
    const example = 'Example\n```xml\n<turn_end reason="answered" answer="Done." />\n```';
    expect(stripToolCallSurfaces(example)).toBe(example);
    const nested = `<turn_end reason="answered" answer='<tool_call>{"name":"fs.read","args":{"path":"guide.txt"}}</tool_call>' />`;
    expect(parseToolCall(nested)).toBeUndefined();
    expect(parseAllToolCalls(nested)).toEqual([]);
  });

  it("filters restored assistant messages while preserving user input and tool results", () => {
    const text = "Still working." + malformed;
    const restored = hydrateFromMessages([
      { role: "user", content: malformed },
      { role: "assistant", content: text },
      { role: "assistant", content: close, toolCalls: [{ id: "read", name: "fs.read", args: { path: "guide.txt" } }] },
      { role: "tool", toolCallId: "read", content: malformed },
    ]);
    expect(transcriptItems(restored.state)).toMatchObject([
      { kind: "user", text: malformed },
      { kind: "assistant", text: "Still working." },
      { kind: "tool", name: "fs.read" },
    ]);
    expect([...restored.toolOutputs.values()]).toEqual([malformed]);
    const saved = hydrateFromClassicTranscript([
      { kind: "user", id: "a", done: true, text: malformed },
      { kind: "assistant", id: "b", done: true, streaming: false, text },
      { kind: "assistant", id: "c", done: true, streaming: false, text: close },
    ]);
    expect(transcriptItems(saved.state)).toMatchObject([
      { kind: "user", text: malformed },
      { kind: "assistant", text: "Still working." },
    ]);
  });
});
