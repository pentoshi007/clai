import { describe, expect, it } from "vitest";
import { stripSentinelTokens, textBeforeToolCall } from "../../../src/agent/tool-call-parser.js";
import { EMPTY_STRIP_STREAM, pushStripChunk } from "../../../src/ui-core/rendering/incremental-strip.js";
import { stripToolCallSurfaces } from "../../../src/ui-core/rendering/strip-tool-surfaces.js";
import { hydrateFromClassicTranscript, hydrateFromMessages } from "../../../src/ui-core/state/transcript-hydrate.js";
import { transcriptItems } from "../../../src/ui-core/state/transcript-types.js";

const heredoc = String.raw`<<'EOF'\nprint('body')\nEOF","timeoutMs":120000}`;
const command = JSON.stringify({ command: "echo body", timeoutMs: 120000 });
const prefix = "Checking the file.\n\n";

describe("unframed argument fragments", () => {
  it.each([
    heredoc,
    heredoc.replaceAll("'EOF'", '"END"').replace("EOF", "END"),
    heredoc.replace("body", "wrap\nreal line break\nbody"),
    heredoc.replaceAll("\\n", "\\r\\n"),
    command,
    heredoc.replace('"timeoutMs"', '"after":[1,2],"name":"build","timeoutMs"'),
    JSON.stringify({ command: "echo body", name: "build", after: [], timeoutMs: 5000 }),
    JSON.stringify({ command: "echo ${value}", timeoutMs: 5000 }),
  ])(
    "never shows a detached payload across chunk boundaries %#", fragment => {
      const source = prefix + fragment;
      for (const size of [1, 2, 7, source.length]) {
        let stream = EMPTY_STRIP_STREAM;
        for (let i = 0; i < source.length; i += size) {
          const next = pushStripChunk(stream, source.slice(i, i + size));
          expect(prefix.startsWith(next.text)).toBe(true);
          stream = next.stream;
        }
        expect(stream.text.trim()).toBe(prefix.trim());
      }
      expect(stripToolCallSurfaces(source).trim()).toBe(prefix.trim());
      expect(stripSentinelTokens(source)).toBe(prefix.trim());
      expect(textBeforeToolCall(source)).toBe(prefix.trim());
    },
  );

  it("strips the same fragment from classic and message history without changing user input", () => {
    const saved = hydrateFromMessages([{ role: "user", content: heredoc }, { role: "assistant", content: prefix + heredoc }]);
    expect(transcriptItems(saved.state)[0]).toMatchObject({ kind: "user", text: heredoc });
    const classic = hydrateFromClassicTranscript([{ kind: "assistant", id: "reply", done: true, text: prefix + heredoc }]);
    for (const state of [saved.state, classic.state]) {
      const item = transcriptItems(state).at(-1);
      expect(item?.kind === "assistant" && item.text.trim()).toBe(prefix.trim());
    }
  });

  it.each([
    "Use x << y, or write <<'EOF' literally.",
    "cat <<'EOF'\nhello\nEOF",
    "<<'EOF'\nhello\nEOF",
    String.raw`<<'EOF'\nhello\nEOF`,
    'The config ends with ","timeoutMs":120000}.',
    '{"timeoutMs":120000}',
    '{"command":"npm test","cwd":"."}',
    '{"command":"example","timeoutMs":1,"label":"config"}',
    heredoc.replace("EOF\"", "END\""),
    "    " + heredoc,
    'The command object is `' + command + '`.',
    "```json\n" + command + "\n```",
    "~~~text\n" + heredoc + "\n~~~",
    "```sh\n" + heredoc + "\n```",
    "This is the string: " + heredoc,
  ])("preserves ordinary answers and code examples %#", text => {
    expect(stripToolCallSurfaces(text)).toBe(text);
    expect(stripSentinelTokens(text)).toBe(text.trim());
    expect(textBeforeToolCall(text)).toBe(text.trim());
  });
});
