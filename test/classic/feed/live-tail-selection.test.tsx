import { createElement } from "react";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { LiveTail } from "../../../src/classic/feed/LiveTail.js";
import type { FeedBlock } from "../../../src/classic/feed/feed-blocks.js";
import { classicTranscriptDocument } from "../../../src/classic/feed/transcript-selection.js";
import { planTranscriptWindow } from "../../../src/classic/feed/transcript-window.js";
import { createInkTheme } from "../../../src/classic/render/ink-theme.js";

describe("LiveTail transcript selection", () => {
  it("renders selected text without changing visible row text", () => {
    const block: FeedBlock = {
      key: "0:a",
      itemId: "a",
      kind: "assistant",
      open: false,
      lines: ["alpha bravo"],
      turnId: undefined,
      sequence: 0,
    };
    const window = planTranscriptWindow([block], 1, 0);
    const document = classicTranscriptDocument([block]);
    const selection = {
      activePane: "transcript" as const,
      range: {
        pane: "transcript" as const,
        anchor: { blockId: "0:a", offset: 1 },
        focus: { blockId: "0:a", offset: 5 },
      },
      dragging: false,
      autoscrollPane: undefined,
    };
    const frame = renderToString(createElement(LiveTail, { window, rows: 1, document, selection }));
    expect(frame.replace(/\u001b\[[0-9;]*m/g, "")).toBe("alpha bravo");
    expect(frame).toBe("alpha bravo");
  });

  it("keeps the row's colors around and inside the highlighted range", () => {
    const block: FeedBlock = {
      key: "0:a",
      itemId: "a",
      kind: "assistant",
      open: false,
      lines: ["\u001b[2m│\u001b[22m \u001b[38;2;17;168;205mcode\u001b[39m tail \u001b[2m│\u001b[22m"],
      turnId: undefined,
      sequence: 0,
    };
    const window = planTranscriptWindow([block], 1, 0);
    const document = classicTranscriptDocument([block]);
    const selection = {
      activePane: "transcript" as const,
      range: {
        pane: "transcript" as const,
        anchor: { blockId: "0:a", offset: 2 },
        focus: { blockId: "0:a", offset: 9 },
      },
      dragging: false,
      autoscrollPane: undefined,
    };
    const ink = createInkTheme({ themeHint: "dark", colorMode: "truecolor", unicode: true });
    const frame = renderToString(createElement(LiveTail, { window, rows: 1, document, selection, ink }));
    expect(frame).toBe("\u001b[2m│\u001b[22m \u001b[38;2;17;168;205m\u001b[7mcode\u001b[39m ta\u001b[27mil \u001b[2m│\u001b[22m");
  });
});
