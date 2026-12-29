import { describe, expect, it } from "vitest";
import { OutputSpool } from "../../../src/app/events/event-buffer.js";
import { buildToolLines } from "../../../src/classic/blocks/tool-lines.js";
import { blockContextFor } from "../../../src/classic/feed/feed-blocks.js";
import { displayWidth, stripAnsi } from "../../../src/classic/render/measure.js";
import { transcriptItems, type ToolItem } from "../../../src/ui-core/state/transcript-types.js";
import { feedView, scriptedTurn } from "../feed/fixture.js";

const turn = scriptedTurn();
const source = transcriptItems(turn.state).find((item): item is ToolItem => item.kind === "tool" && item.name === "shell.exec")!;

function renderCard(item: ToolItem, output: string, columns: number): string[] {
  const spool = new OutputSpool();
  spool.append(item.toolCallId, output);
  const state = { ...turn.state, order: [item.id], byId: new Map([[item.id, item]]) };
  const ctx = blockContextFor(state, { ...feedView(turn, { columns }), spool });
  const lines = buildToolLines(ctx, { ...item, status: "ok", exitCode: undefined });
  for (const row of lines) expect(displayWidth(row)).toBeLessThanOrEqual(columns);
  return lines.map(stripAnsi).map((row) => row.replace(/\s+$/, ""));
}

describe("classic compact job cards", () => {
  it("replaces Shell with Started and shows kind, name, and pid across widths", () => {
    const receipt = [
      "OS process launch confirmed: id=deadbeef (canonical job ID) pid=9911",
      "Name: Canonical regression suite",
      "Command: npm run test:deterministic -- --reporter=dot",
      "Artifact: /tmp/det.log",
      "Responder owns completion tracking for this self-completing job.",
    ].join("\n");
    for (const columns of [40, 80]) {
      const lines = renderCard({ ...source, name: "shell.exec", argsDisplay: "npm run test:deterministic" }, receipt, columns);
      expect(lines[0]).toContain("Started");
      expect(lines[0]).not.toContain("Shell");
      expect(lines[0]).not.toContain("test:deterministic");
      expect(lines[1]).toBe(columns === 40 ? "  └ job deadbeef · responder job · runn…" : "  └ job deadbeef · responder job · running");
      expect(lines[2]).toBe("    name Canonical regression suite");
      expect(lines[3]).toBe("    pid 9911");
      expect(lines[4]).toContain("click to expand");
    }
  });

  it("shows Moved for a timed-out foreground promotion and Read job for job.read", () => {
    const receipt = [
      "Command did not finish within 1000 ms in the foreground. Running command moved to Responder without restarting: id=f00dbabe (canonical job ID) pid=777",
      "Name: Build checks",
      "Command: npm run build",
      "Artifact: /tmp/build.log",
      "Responder owns completion tracking for this self-completing job.",
    ].join("\n");
    const moved = renderCard({ ...source, name: "shell.exec", argsDisplay: "npm run build" }, receipt, 80);
    expect(moved[0]).toContain("Moved");
    expect(moved[1]).toBe("  └ job f00dbabe · responder job · running");
    expect(moved[2]).toBe("    name Build checks");
    expect(moved[3]).toBe("    pid 777");
    expect(moved[4]).toBe("    note timed out after 1000 ms");

    const read = renderCard(
      { ...source, name: "job.read", argsDisplay: JSON.stringify({ jobId: "f00dbabe", summary: "Build passed." }) },
      "Responder job f00dbabe (completion:abc) marked delivered and read after model analysis.",
      80,
    );
    expect(read[0]).toContain("Read job");
    expect(read[1]).toBe("  └ job f00dbabe · responder job · read");
    expect(read[2]).toBe("    summary Build passed.");
  });
});
