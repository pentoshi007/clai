import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boundCheckpoint, OrchestrationStore } from "../../src/agent/subagents/orchestration-store.js";
import type { OrchestrationState } from "../../src/agent/subagents/hacker-types.js";
import type { SubagentCheckpoint } from "../../src/agent/subagents/types.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clai-orch-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const state: OrchestrationState = {
  schemaVersion: 1, sessionId: "sess-1", targetDir: "/tmp/target", engagementType: "bug_bounty", phase: "testing",
  reconRevisions: 1, reviewerRounds: 0, coverageEpoch: 1, maxConcurrent: 3, activeReviewKey: "child-1:1",
  partitions: [], reviewQueue: [], findings: [], capabilities: [], deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: 10,
};

describe("orchestration store", () => {
  it("round-trips orchestration state and falls back safely on corrupt files", () => {
    const store = new OrchestrationStore(tempDir());
    expect(store.loadState()).toBeUndefined();
    store.saveState(state);
    expect(store.loadState()).toEqual(state);
    writeFileSync(store.statePath, "{corrupt");
    expect(store.loadState()).toBeUndefined();
    writeFileSync(store.statePath, JSON.stringify({ ...state, schemaVersion: 2 }));
    expect(store.loadState()).toBeUndefined();
  });

  it("persists checkpoints, reports, debriefs, meta and events per child shard", () => {
    const store = new OrchestrationStore(tempDir());
    const checkpoint: SubagentCheckpoint = { messages: [{ role: "system", content: "core" }, { role: "user", content: "task" }], nativeTools: true };
    store.writeCheckpoint("child-1", 2, checkpoint);
    expect(store.readCheckpoint("child-1", 2)).toEqual(checkpoint);
    store.writeReport("child-1", 2, "Status: complete\n## Summary\nDone");
    expect(readFileSync(join(store.runDir("child-1"), "report-a2.md"), "utf8")).toContain("Status: complete");
    const debrief = { falsifiedClaims: [], observedDeltas: [], adjacentPivots: [], spinoffSurfaces: ["admin.example.test"], createdFiles: [], excludedEntries: 0 };
    store.writeDebrief("child-1", 2, debrief);
    expect(store.readDebrief("child-1", 2)).toEqual(debrief);
    store.writeMeta("child-1", { role: "hacker_tester" });
    expect(store.readMeta("child-1")).toEqual({ role: "hacker_tester" });
    store.appendRunEvent("child-1", { kind: "finding" });
    store.appendEvent({ kind: "phase", phase: "testing" });
    expect(readFileSync(join(store.runDir("child-1"), "events.jsonl"), "utf8")).toContain("finding");
    expect(readFileSync(store.eventsPath, "utf8")).toContain("testing");
  });

  it("keeps raw evidence unredacted and rejects unsafe child ids", () => {
    const store = new OrchestrationStore(tempDir());
    const raw = "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature";
    const path = store.writeEvidence("child-1", "capture.txt", raw);
    expect(readFileSync(path, "utf8")).toBe(raw);
    expect(() => store.runDir("../escape")).toThrow(/Invalid child ID/);
  });
});

describe("orchestration checkpoint size limits", () => {
  it("bounds inline attachments without rewriting the prefix or losing pending tools", () => {
    const checkpoint: SubagentCheckpoint = {
      messages: [
        { role: "system", content: "core" }, { role: "user", content: "task" },
        { role: "user", content: "Preview", images: [{ mediaType: "image/png", dataBase64: "x".repeat(8000) }] },
        { role: "assistant", content: "", toolCalls: [{ name: "fs.read", id: "read", args: { path: "file" } }] },
      ],
      pending: { native: true, next: 0, calls: [{ name: "fs.read", args: { path: "file" } }] },
    };
    const bounded = boundCheckpoint(checkpoint, 1200);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(1200);
    expect(bounded.messages.slice(0, 2)).toEqual(checkpoint.messages.slice(0, 2));
    expect(bounded.pending).toEqual(checkpoint.pending);
    expect(bounded.messages[2]?.content).toContain("omitted");
    expect(checkpoint.messages[2]?.images).toHaveLength(1);
  });

  it("uses serialized bytes for multibyte text and fails explicitly if the prefix alone cannot fit", () => {
    const prefix = [{ role: "system" as const, content: "core" }, { role: "user" as const, content: "task" }];
    const checkpoint: SubagentCheckpoint = { messages: [...prefix, { role: "assistant", content: "語\n".repeat(4000) }] };
    const bounded = boundCheckpoint(checkpoint, 340);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(340);
    expect(bounded.messages.slice(0, 2)).toEqual(prefix);
    expect(boundCheckpoint(bounded, 340)).toBe(bounded);
    expect(() => boundCheckpoint(checkpoint, 16)).toThrow(/checkpoint/i);
  });

  it("bounds oversized checkpoints while keeping the system and first user message", () => {
    const big = "x".repeat(5000);
    const checkpoint: SubagentCheckpoint = {
      messages: [
        { role: "system", content: "core" },
        { role: "user", content: "task" },
        { role: "user", content: big },
        { role: "assistant", content: big },
      ],
    };
    const bounded = boundCheckpoint(checkpoint, 9000);
    expect(bounded.messages[0]?.content).toBe("core");
    expect(bounded.messages[1]?.content).toBe("task");
    expect(bounded.messages[2]?.content.length).toBeLessThan(big.length);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(9000);
  });
});
