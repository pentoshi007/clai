import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OrchestrationStore } from "../../src/agent/subagents/orchestration-store.js";
import { mergeShard, type FindingDraft } from "../../src/agent/subagents/shard-merger.js";

const dirs: string[] = [];

function store(): OrchestrationStore {
  const dir = mkdtempSync(join(tmpdir(), "clai-merge-"));
  dirs.push(dir);
  return new OrchestrationStore(dir);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const draft = (overrides: Partial<FindingDraft> = {}): FindingDraft => ({
  vulnClass: "idor", host: "api.example.test", method: "GET", routeTemplate: "/v1/users/123", param: "id",
  principal: "user-a", severity: "HIGH", proofBasis: "executed-live", measuredImpact: "read 3 users",
  evidenceRefs: ["evidence/a.txt"], title: "IDOR on user export", ...overrides,
});

describe("shard merger", () => {
  it("reports every file it writes so stale-write checks can name the merge", () => {
    const target = store();
    const written: string[] = [];
    mergeShard({
      store: target, childId: "child-1", attempt: 1, findings: [draft()], evidence: [{ name: "capture.txt", content: "bytes" }],
      deadEnds: [{ id: "D-1", intent: "probe", vector: "idor", host: "api.example.test", routeTemplate: "/v1/users", principal: "user-a" }], rebuildSurfaces: true, noteWrite: (path) => written.push(path),
    });
    const evidence = readFileSync(join(target.targetDir, "evidence", "index.jsonl"), "utf8");
    const blob = (JSON.parse(evidence.trim()) as { path: string }).path;
    expect(new Set(written)).toEqual(new Set([
      join(target.targetDir, "findings", "F-01-idor-on-user-export.md"),
      join(target.targetDir, blob), join(target.targetDir, "evidence", "index.jsonl"),
      join(target.targetDir, "dead-ends.jsonl"), join(target.targetDir, "surfaces", "index.md"),
      target.statePath, target.eventsPath,
    ]));
  });

  it("reports the saved state even when appending the merge event fails", () => {
    const target = store();
    const written: string[] = [];
    target.appendEvent = () => { throw new Error("disk full"); };
    expect(() => mergeShard({ store: target, childId: "child-1", attempt: 1, findings: [draft()], noteWrite: (path) => written.push(path) })).toThrow("disk full");
    expect(written).toContain(target.statePath);
  });

  it("assigns sequential F-NN ids and dedupes identical findings", () => {
    const target = store();
    const first = mergeShard({ store: target, childId: "child-1", attempt: 1, findings: [draft()] });
    expect(first.assigned).toEqual([expect.objectContaining({ id: "F-01", status: "new" })]);
    const second = mergeShard({ store: target, childId: "child-2", attempt: 1, findings: [draft({ routeTemplate: "/v1/users/999" })] });
    expect(second.assigned).toEqual([expect.objectContaining({ id: "F-01", status: "merged" })]);
    const third = mergeShard({ store: target, childId: "child-3", attempt: 1, findings: [draft({ vulnClass: "sqli", routeTemplate: "/v1/search" })] });
    expect(third.assigned).toEqual([expect.objectContaining({ id: "F-02", status: "new" })]);
    expect(existsSync(join(target.targetDir, "findings", "F-01-idor-on-user-export.md"))).toBe(true);
    expect(target.loadState()?.findings).toHaveLength(2);
  });

  it("upgrades stronger proof with DUP_BETTER and flags stale reports", () => {
    const target = store();
    mergeShard({ store: target, childId: "child-1", attempt: 1, findings: [draft({ proofBasis: "static-analysis-unexecuted", measuredImpact: "", evidenceRefs: ["a"] })] });
    const state = target.loadState()!;
    target.saveState({ ...state, findings: state.findings.map((finding) => ({ ...finding, reportEvidenceVersion: 1, submissionDir: "submission/F-01-idor" })) });
    const upgraded = mergeShard({
      store: target, childId: "child-2", attempt: 1,
      findings: [draft({ proofBasis: "executed-live", measuredImpact: "read 3 users", evidenceRefs: ["a", "b"] })],
    });
    expect(upgraded.assigned[0]).toMatchObject({ id: "F-01", status: "upgraded" });
    expect(upgraded.staleReports).toEqual(["submission/F-01-idor"]);
    expect(target.loadState()?.findings[0]?.evidenceVersion).toBe(2);
  });

  it("indexes evidence by SHA-256 without duplicating blobs and rebuilds the surfaces index", () => {
    const target = store();
    const first = mergeShard({ store: target, childId: "child-1", attempt: 1, evidence: [{ name: "capture.txt", content: "same-bytes" }] });
    expect(first.evidenceIndexed).toBe(1);
    const second = mergeShard({ store: target, childId: "child-2", attempt: 1, evidence: [{ name: "copy.txt", content: "same-bytes" }] });
    expect(second.evidenceIndexed).toBe(0);
    const index = readFileSync(join(target.targetDir, "evidence", "index.jsonl"), "utf8").trim().split("\n");
    expect(index).toHaveLength(1);
    const surfaces = join(target.targetDir, "surfaces");
    mergeShard({ store: target, childId: "child-1", attempt: 1, rebuildSurfaces: true });
    expect(existsSync(join(surfaces, "index.md"))).toBe(true);
  });
});
