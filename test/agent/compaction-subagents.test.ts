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

    for (const identity of ["developer", "hacker"] as const) {
      for (const prompt of [
        buildCompactionUserPrompt({ source: { kind: "transcript", text: "t" }, durableState, orchestration: true, identity }),
        buildDirectCompactionPrompt({ messages: [], durableState, orchestration: true, identity }),
        buildCompactionReducePrompt({ partials: ["p"], durableState, orchestration: true, identity }),
      ]) {
        expect(prompt).toContain("CONTEXT COMPACTION — ORCHESTRATED SESSION");
        expect(prompt).toContain("Preserve unreported observations");
        expect(prompt).toContain("Main agent (orchestrator)");
        expect(prompt).toContain("Subagent roster");
        expect(prompt).toContain("queued follow-ups, unread mail");
        expect(prompt).toContain("DURABLE STATE Orchestration and Subagents lines");
        expect(prompt).not.toMatch(/\bsubagent\.(?:read|list)\b/);
        if (identity === "hacker") {
          expect(prompt).toContain("reviewState/delivery state");
          expect(prompt).toContain("partitions pending/assigned/completed/blocked");
        } else {
          expect(prompt).toContain("integration status (pending/held/applied/conflict/failed/discarded)");
          expect(prompt).toContain("owned scope paths");
        }
      }
      const orchChunk = buildCompactionChunkPrompt({ chunk: "work", index: 0, total: 2, orchestration: true, identity });
      expect(orchChunk).toContain("### Orchestrator actions");
      expect(orchChunk).toContain("### Subagents and delivery states");
      expect(orchChunk).toContain(identity === "hacker" ? "targetScope/partition" : "owned scope");
      expect(orchChunk).not.toMatch(/\bsubagent\.(?:read|list)\b/);
    }
  });
});
