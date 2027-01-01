import { describe, expect, it } from "vitest";
import {
  buildCompactionChunkPrompt,
  buildCompactionReducePrompt,
  buildCompactionUserPrompt,
  buildDirectCompactionPrompt,
} from "../../src/agent/compaction-summary.js";

function expectSubagentIdentity(prompt: string): void {
  expect(prompt).toContain("Delegated workers are subagents");
  expect(prompt).toContain("id and attempt");
  expect(prompt).toContain("whether its result was read");
  expect(prompt).toContain("recoverable by id and attempt");
  expect(prompt).toContain("Keep background jobs and Responder tasks separate from subagents");
  expect(prompt).not.toMatch(/\bsubagent\.(?:read|list)\b/);
}

function expectRegionSubagents(prompt: string): void {
  expect(prompt).toContain("tool, web and subagent findings");
  expect(prompt).not.toMatch(/\bsubagent\.(?:read|list)\b/);
}

describe("explicit subagent identity during compaction", () => {
  it.each(["default", "plan-implement"] as const)(
    "preserves subagents in every %s compaction strategy",
    (purpose) => {
      const durableState = "Subagents: [child-1] Inspect source (completed, attempt 2, result read)";
      expectSubagentIdentity(buildCompactionUserPrompt({
        purpose,
        source: { kind: "transcript", text: "Subagent child-1 verified the source." },
        durableState,
      }));
      expectSubagentIdentity(buildDirectCompactionPrompt({ purpose, durableState, messages: [] }));
      expectRegionSubagents(buildCompactionChunkPrompt({
        purpose,
        chunk: "Subagent child-1 verified the source.",
        index: 0,
        total: 2,
      }));
      expectSubagentIdentity(buildCompactionReducePrompt({
        purpose,
        partials: ["Subagents: child-1 completed; source verified."],
        durableState,
      }));
    },
  );

  it("leaves non-orchestration prompts identical and adds orchestration guidance only when enabled", () => {
    const durableState = "Orchestration: ON (limit=6, live=2, free=4, hacker, phase=testing)";
    const soloDirect = buildDirectCompactionPrompt({ messages: [], durableState });
    expect(soloDirect).toBe(buildDirectCompactionPrompt({ messages: [], durableState, orchestration: false }));
    expect(soloDirect).not.toContain("\nORCHESTRATION\n");
    expect(soloDirect).not.toContain("Preserve unreported observations");

    const workerDirect = buildDirectCompactionPrompt({ messages: [], preserveUnreported: true });
    expect(workerDirect).toContain("Preserve unreported observations");
    expect(workerDirect).not.toContain("\nORCHESTRATION\n");

    const soloChunk = buildCompactionChunkPrompt({ chunk: "work", index: 0, total: 2 });
    expect(soloChunk).toBe(buildCompactionChunkPrompt({ chunk: "work", index: 0, total: 2, orchestration: false }));
    expect(soloChunk).not.toContain("### Orchestration and subagents");

    for (const prompt of [
      buildCompactionUserPrompt({ source: { kind: "transcript", text: "t" }, durableState, orchestration: true }),
      buildDirectCompactionPrompt({ messages: [], durableState, orchestration: true }),
      buildCompactionReducePrompt({ partials: ["p"], durableState, orchestration: true }),
    ]) {
      expect(prompt).toContain("\nORCHESTRATION\n");
      expect(prompt).toContain("Preserve unreported observations");
      expect(prompt).toContain("Separate main-agent (orchestrator) actions from delegated subagent work");
      expect(prompt).toContain("queued follow-ups, unread child mail");
      expect(prompt).toContain("DURABLE STATE Orchestration and Subagents lines are authoritative");
      expect(prompt).not.toMatch(/\bsubagent\.(?:read|list)\b/);
    }

    const orchChunk = buildCompactionChunkPrompt({ chunk: "work", index: 0, total: 2, orchestration: true });
    expect(orchChunk).toContain("### Orchestration and subagents");
    expect(orchChunk).toContain("separate main-agent decisions, edits, reviews and saved records from subagent work");
    expect(orchChunk).not.toMatch(/\bsubagent\.(?:read|list)\b/);
  });
});
