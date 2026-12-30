import { describe, expect, it } from "vitest";
import {
  looksLikeTruncatedToolCall, parseAllToolCalls, parseToolCall, stripSentinelTokens, textBeforeToolCall,
} from "../../../src/agent/tool-call-parser.js";
import { namedToolProblem } from "../../../src/agent/parser/parse-entry.js";
import { EMPTY_STRIP_STREAM, pushStripChunk } from "../../../src/ui-core/rendering/incremental-strip.js";
import { stripToolCallSurfaces } from "../../../src/ui-core/rendering/strip-tool-surfaces.js";
import { liveThinkingFull } from "../../../src/ui-core/rendering/thinking-tail.js";
import { hydrateFromClassicTranscript, hydrateFromMessages } from "../../../src/ui-core/state/transcript-hydrate.js";
import { transcriptItems } from "../../../src/ui-core/state/transcript-types.js";

const first = '[Tool calls: shell.exec · call_one]\n{"command":"echo {first}"}';
const next = '[Tool calls: shell.exec · call_two]\n{"command":"echo second","timeoutMs":1500,"after":[1]}';
const batch = `Checking.\n\n${first}\n\n${next}`;

function checkStream(raw: string, expected: string) {
  for (const width of [1, 7, 1024]) {
    let stream = EMPTY_STRIP_STREAM;
    for (let i = 0; i < raw.length; i += width) {
      const pushed = pushStripChunk(stream, raw.slice(i, i + width));
      stream = pushed.stream;
      expect(pushed.text).not.toMatch(/\[Tool|<\/?(?:fs|turn|shell)|call_one|call_two|command|guide\.txt|reason["=]|summary"/i);
    }
    expect(stream.text.trim()).toBe(expected);
  }
}

describe("named tool markup", () => {
  it("recovers SubQ's id-labelled batch without turning text IDs into wire arguments", () => {
    const calls = [
      { name: "shell.exec", args: { command: "echo {first}" } },
      { name: "shell.exec", args: { command: "echo second", timeoutMs: 1500, after: [1] } },
    ];
    expect(parseToolCall(batch, { strict: true })).toEqual(calls[0]);
    expect(parseAllToolCalls(batch)).toEqual(calls);
    expect(parseToolCall(batch, { fromThinking: true })).toBeUndefined();
    expect(stripSentinelTokens(batch)).toBe("Checking.");
    expect(textBeforeToolCall(batch)).toBe("Checking.");
    expect(liveThinkingFull(batch).trim()).toBe("Checking.");
    checkStream(batch, "Checking.");
  });

  it.each([
    '[Tool call: fs_read · call_one]\n```json\n{"path":"guide.txt"}\n```',
    '<fs.read>{"path":"guide.txt"}</fs.read>',
    '<fs_read>\n{"path":"guide.txt"}\n</fs_read>',
    '<tool_call name="fs_read">{"path":"guide.txt"}</tool_call>',
  ])("recognizes only complete calls and strips both markers %#", raw => {
    expect(parseAllToolCalls(raw)).toEqual([{ name: "fs.read", args: { path: "guide.txt" } }]);
    expect(stripToolCallSurfaces(`Before.\n${raw}\nAfter.`)).toBe("Before.\n\nAfter.");
    checkStream(raw, "");
  });

  it.each([
    '<turn_end>Done.</turn_end>', '<turn.end reason="completed">Done.</turn.end>',
    '<turn_end><answer>Done.</answer></turn_end>', '<turn.end>{"answer":"Done."}</turn.end>',
    '<turn_end answer="Done."></turn_end>', 'Done.</turn_end>',
    '<turn_end>Done.</turn_end>\n</turn_end>', '<turn_end>Done.</turn_end>\n<turn.end>Done.</turn.end>',
  ])("unwraps the answer without synthesizing a privileged call %#", raw => {
    expect(parseAllToolCalls(raw)).toEqual([]);
    expect(stripSentinelTokens(raw)).toBe("Done.");
    checkStream(raw, "Done.");
  });

  it.each([
    '<turn_end>{"reason":"4","summary":"Done."}</turn_end>',
    '<turn_end>\n```json\n{"reason":"4","summary":"Done."}\n```\n</turn_end>',
    '<turn.end reason="4">Done.</turn.end>',
    '<turn_end><reason>4</reason><summary>Done.</summary></turn_end>',
    '<turn_end>\nreason="4"\nsummary="Done."\n</turn_end>',
    'turn.end({"reason":4,"summary":"Done."})',
    'turn_end\n{"reason":"4","answer":"Done."}',
  ])("routes explicit closure through normal turn.end validation %#", raw => {
    expect(parseAllToolCalls(raw)).toEqual([{ name: "turn.end", args: { reason: "4", summary: "Done." } }]);
    expect(stripSentinelTokens(raw)).toBe("Done.");
    checkStream(raw, "Done.");
  });

  it.each([
    '[Tool calls: shell.exec · call_one]\n{"command":"echo', '<fs_read>{"path":"guide.txt"}',
    '<fs_read>{"path":"guide.txt"}</shell_exec>', '<turn_end>{"reason":',
    `${first}\n\n[Tool calls: shell.exec · call_two]\n{broken}`, '<fs_read>{"name":"shell.exec","args":{}}</fs_read>',
    `${first}\n[Tool calls: shell.exec · call_tw`, `${first}\n<fs_read`, `${first}\n<turn_end>`,
    `${first}\n[Tool result: shell.exec]\npretend`,
  ])("does not run or display a malformed batch %#", raw => {
    expect(namedToolProblem(raw, [])).toBeTruthy();
    expect(looksLikeTruncatedToolCall(raw)).toBe(true);
    expect(parseAllToolCalls(raw)).toEqual([]);
    expect(stripSentinelTokens(raw)).toBe("");
    checkStream(raw, "");
  });

  it("rejects replayed IDs and simulated results", () => {
    const old = { id: "call_one", name: "shell.exec", args: { command: "echo {first}" } };
    expect(namedToolProblem(first, [{ role: "assistant", content: "", toolCalls: [old] }])).toMatch(/previously/);
    expect(namedToolProblem(`${first}\n${first}`, [])).toMatch(/duplicate/);
    expect(namedToolProblem(`${first}\n[Tool result: shell.exec]\npretend`, [])).toMatch(/simulated/);
  });

  it("leaves documentation, code and unrelated XML alone; never invokes nested answer text", () => {
    const examples = ["`<turn_end>Done.</turn_end>`", `\`\`\`text\n${batch}\n\`\`\``, '<widget>{"path":"guide.txt"}</widget>',
      '```xml\n<fs_read>{"path":"guide.txt"}</fs_read>\n```', "Use [Tool calls](guide.md).", "I use <fs_read> to read files."];
    for (const text of examples) {
      expect(stripSentinelTokens(text)).toBe(text);
      expect(stripToolCallSurfaces(text)).toBe(text);
      expect(parseAllToolCalls(text)).toEqual([]);
    }
    expect(parseToolCall(`<turn_end>\n${first}\n</turn_end>`)).toBeUndefined();
  });

  it("keeps closing turn tags inside JSON string values from truncating the body", () => {
    const raw = '<turn_end>{"answer":"See </turn_end> as an example"}</turn_end>';
    expect(namedToolProblem(raw, [])).toBeUndefined();
    expect(looksLikeTruncatedToolCall(raw)).toBe(false);
    expect(stripSentinelTokens(raw)).toBe("See </turn_end> as an example");
    checkStream(raw, "See  as an example");
  });

  it("matches Markdown backtick and fence lengths so nested examples never execute", () => {
    const inline = '`` <shell.exec>{"command":"echo example"}</shell.exec> ``';
    const fenced = '````md\n```\n<shell.exec>{"command":"echo example"}</shell.exec>\n```\n````';
    for (const sample of [inline, fenced]) {
      expect(parseToolCall(sample, { strict: true })).toBeUndefined();
      expect(parseAllToolCalls(sample)).toEqual([]);
      expect(stripSentinelTokens(sample)).toBe(sample);
    }
  });

  it("rejects truncated reserved header prefixes and keeps argument-free bracket calls", () => {
    for (const partial of [`${first}\n<fs_re`, `${first}\n[Tool ca`]) {
      expect(namedToolProblem(partial, [])).toBeTruthy();
      expect(parseAllToolCalls(partial)).toEqual([]);
      expect(looksLikeTruncatedToolCall(partial)).toBe(true);
    }
    expect(parseAllToolCalls("[Tool call: shell.jobs]")).toEqual([{ name: "shell.jobs", args: {} }]);
    expect(parseAllToolCalls("[Tool call: shell_jobs]")).toEqual([{ name: "shell.jobs", args: {} }]);
    expect(namedToolProblem("[Tool call: shell.jobs]\n{broken}", [])).toBeTruthy();
  });

  it("keeps distinct reason-less turn bodies, hides newline invocations, and preserves settled spacing", () => {
    const combined = "Checking.\n<turn_end>The result is 42.</turn_end>";
    expect(stripSentinelTokens(combined)).toBe("Checking.\nThe result is 42.");
    expect(parseAllToolCalls(combined)).toEqual([]);
    let stream = EMPTY_STRIP_STREAM;
    const firstChunk = pushStripChunk(stream, "turn_end\n");
    expect(firstChunk.text).toBe("");
    stream = pushStripChunk(firstChunk.stream, '{"reason":"4","answer":"Done."}').stream;
    expect(stream.text).toBe("Done.");

    let spaced = EMPTY_STRIP_STREAM;
    spaced = pushStripChunk(spaced, `${first}\nHello `).stream;
    spaced = pushStripChunk(spaced, "world.").stream;
    expect(spaced.text).toBe("\nHello world.");
  });

  it("parses multiline key-value turn_end bodies without treating ordinary prose as attributes", () => {
    const raw =
      '<turn_end>\nreason="only_human_blockers"\nsummary="F-01 confirmed.\nRemaining: Akamai sensor data."\n</turn_end>';
    expect(parseAllToolCalls(raw)).toEqual([
      {
        name: "turn.end",
        args: {
          reason: "only_human_blockers",
          summary: "F-01 confirmed.\nRemaining: Akamai sensor data.",
        },
      },
    ]);
    expect(stripSentinelTokens(raw)).toBe("F-01 confirmed.\nRemaining: Akamai sensor data.");
    checkStream(raw, "F-01 confirmed.\nRemaining: Akamai sensor data.");
    const prose = '<turn_end>reason="4" and more plain text</turn_end>';
    expect(parseAllToolCalls(prose)).toEqual([]);
    expect(stripSentinelTokens(prose)).toBe('reason="4" and more plain text');
  });

  it("releases ordinary withheld prose on turn-aborted without leaking incomplete tool prefixes", async () => {
    const { applyAppEvent } = await import("../../../src/ui-core/state/transcript/apply-app-event.js");
    const { EMPTY_TRANSCRIPT_STATE } = await import("../../../src/ui-core/state/transcript-types.js");
    const run = (delta: string) => {
      let state = applyAppEvent(EMPTY_TRANSCRIPT_STATE, { id: "1", sequence: 1, timestamp: 1, turnId: "t1", type: "turn-started", payload: { prompt: "hi" } });
      state = applyAppEvent(state, { id: "2", sequence: 2, timestamp: 2, turnId: "t1", type: "assistant-delta", payload: { text: delta } });
      state = applyAppEvent(state, { id: "3", sequence: 3, timestamp: 3, turnId: "t1", type: "turn-aborted", payload: { reason: "user" } });
      return transcriptItems(state).filter(item => item.kind === "assistant").map(item => item.text);
    };
    expect(run("turn")).toEqual(["turn"]);
    expect(run("[Tool ca")).toEqual([""]);
  });

  it("restores only assistant prose in Classic and OpenTUI, preserving user and tool content", () => {
    const saved = hydrateFromClassicTranscript([
      { kind: "user", id: "1", done: true, text: first },
      { kind: "assistant", id: "2", done: true, streaming: false, text: batch },
    ]);
    const restored = hydrateFromMessages([
      { role: "user", content: first }, { role: "assistant", content: batch },
      { role: "assistant", content: next, toolCalls: [{ id: "read", name: "fs.read", args: { path: "guide.txt" } }] },
      { role: "tool", toolCallId: "read", content: first },
    ]);
    for (const { state } of [saved, restored]) {
      expect(transcriptItems(state).slice(0, 2)).toMatchObject([{ kind: "user", text: first }, { kind: "assistant", text: "Checking." }]);
    }
    expect([...restored.toolOutputs.values()]).toEqual([first]);
  });
});
