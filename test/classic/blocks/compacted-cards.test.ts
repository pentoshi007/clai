import { describe, expect, it } from "vitest";
import { buildCompactedLines } from "../../../src/classic/blocks/compacted-lines.js";
import { blockContextFor } from "../../../src/classic/feed/feed-blocks.js";
import { estimatedBlockRows } from "../../../src/classic/feed/estimated-height.js";
import { displayWidth, stripAnsi } from "../../../src/classic/render/measure.js";
import { transcriptItems, type CompactedItem } from "../../../src/ui-core/state/transcript-types.js";
import { feedView, scriptedTurn } from "../feed/fixture.js";

const turn = scriptedTurn();
const compacted = transcriptItems(turn.state).find((item): item is CompactedItem => item.kind === "compacted")!;
const summary = "Session goal: add pagination. Files touched: src/db/users.ts, src/routes/users.ts.";

function card(item: CompactedItem, columns: number, expanded = false): string[] {
  const state = { ...turn.state, expandOutputGlobal: expanded };
  const ctx = blockContextFor(state, feedView(turn, { columns }));
  const lines = buildCompactedLines(ctx, item);
  for (const row of lines) expect(displayWidth(row)).toBeLessThanOrEqual(columns);
  return lines.map(stripAnsi).map((row) => row.replace(/\s+$/, ""));
}

describe("classic compacted context cards", () => {
  it("shows the original preview under the concise heading", () => {
    const item = { ...compacted, summary: "Session goal\nsecond\nthird\nfourth" };
    const collapsed = card(item, 80);
    expect(collapsed[0]).toBe("• Compacted context · 0.4s · ~48,200 → ~9,100 tokens");
    expect(collapsed.join("\n")).toContain("Session goal");
    expect(collapsed.join("\n")).not.toContain("fourth");
    expect(card(item, 80, true).join("\n")).toContain("fourth");
  });

  it("keeps the whole summary, the error and the disclosure when expanded", () => {
    const short = "Session goal: add pagination.";
    const expanded = card({ ...compacted, summary: short }, 120, true);
    expect(expanded.join("\n")).toContain(short);
    expect(expanded.at(-1)).toBe("    - click to collapse · ctrl+O");
    const failed = card({ ...compacted, summary: "", error: "provider rejected compaction" }, 80, true);
    expect(failed.join("\n")).toContain("Compaction failed");
    expect(failed.join("\n")).toContain("provider rejected compaction");
  });

  it("reports a failure with the before count and no fabricated after count", () => {
    const collapsed = card({ ...compacted, beforeTokens: 226_009, afterTokens: undefined, error: "empty summary" }, 120);
    expect(collapsed[0]).toBe("• Compaction failed · 0.4s · ~226,009 tokens → original retained");
    expect(collapsed.join("\n")).toContain("empty summary");
  });

  it("never implies an after count while streaming", () => {
    const streaming = card({ ...compacted, afterTokens: undefined, streaming: true, summary }, 120);
    expect(streaming[0]).toContain("~48,200 tokens before");
    expect(streaming.join("\n")).not.toContain("→");
    expect(streaming.join("\n")).toContain("Session goal");
  });

  it("estimates the collapsed card height it actually renders", () => {
    expect(estimatedBlockRows({ ...compacted, summary }, 80)).toBe(card({ ...compacted, summary }, 80).length);
  });
});
