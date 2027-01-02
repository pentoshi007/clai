import { afterEach, describe, expect, it, vi } from "vitest";
import type { SubagentRun } from "../../../src/agent/subagents/types.js";
import { agentInfoHeight, agentInfoRows } from "../../../src/ui-core/agents/agent-info.js";
import { subagentDurationLabel } from "../../../src/ui-core/rendering/duration.js";
import { subagentRunTags, watchSubagents } from "../../../src/ui-core/rendering/subagent-source.js";

function run(extra: Partial<SubagentRun> = {}): SubagentRun {
  return {
    id: "inspector", parentSessionId: "parent", title: "Inspect orchestration",
    prompt: "Trace delegation and report evidence", cwd: "/workspace", provider: "openai", model: "test",
    attempt: 1, status: "running", createdAt: 1, updatedAt: 1, events: [], ...extra,
  };
}

const infoValue = (snapshot: SubagentRun, label: string): string | undefined =>
  agentInfoRows(snapshot, 1000).find((row) => row.label === label)?.value;

const sharedTree = { isolation: "shared" as const, source: "/workspace", checkout: "/workspace", cwd: "/workspace/pkg" };
const worktree = { isolation: "worktree" as const, source: "/workspace", checkout: "/tmp/checkout", cwd: "/tmp/checkout" };
const twoFiles = [{ path: "src/a.ts", change: "modified" as const }, { path: "src/b.ts", change: "added" as const }];

afterEach(() => {
  vi.useRealTimers();
});

describe("subagent duration", () => {
  it.each(["running", "stopping"] as const)("keeps %s time live across activity updates", (status) => {
    const snapshot = run({ status, createdAt: 1000, startedAt: 1000, updatedAt: 9000 });
    expect(subagentDurationLabel(snapshot, 11_000)).toBe("elapsed 10s");
    expect(subagentDurationLabel(snapshot, 66_000)).toBe("elapsed 1m05s");
  });

  it.each(["completed", "partial", "stopped", "error"] as const)("freezes %s duration at settlement", (status) => {
    const snapshot = run({ status, createdAt: 1000, startedAt: 8000, updatedAt: 12_000 });
    expect(subagentDurationLabel(snapshot, 100_000)).toBe("duration 4.0s");
    expect(subagentDurationLabel(snapshot, 200_000)).toBe("duration 4.0s");
  });

  it("labels legacy multi-attempt totals and omits invalid spans", () => {
    expect(subagentDurationLabel(run({ attempt: 2, createdAt: 1000 }), 11_000)).toBe("total elapsed 10s");
    expect(subagentDurationLabel(run({ attempt: 2, status: "stopped", createdAt: 1000, updatedAt: 11_000 }), 90_000)).toBe("total duration 10s");
    expect(subagentDurationLabel(run({ startedAt: 2000 }), 1000)).toBe("");
    expect(subagentDurationLabel(run({ startedAt: NaN }), 1000)).toBe("");
  });
});

describe("agent details", () => {
  it("always names the status, id, model and workspace", () => {
    const snapshot = run({ startedAt: 1 });
    expect(agentInfoRows(snapshot, 1001).map((row) => row.label)).toEqual(["Status", "Agent", "Model", "Workspace"]);
    expect(infoValue(snapshot, "Status")).toContain("running · attempt 1 · research");
    expect(infoValue(snapshot, "Agent")).toBe("inspector");
    expect(agentInfoHeight(snapshot, false, 1001)).toBe(1);
    expect(agentInfoHeight(snapshot, true, 1001)).toBe(5);
  });

  it("shows the limits, pause cause and held changes when they apply", () => {
    const snapshot = run({
      mode: "implement", status: "paused", scope: ["/workspace/src"], maxToolCalls: 20, maxRuntimeMs: 60_000,
      pause: { status: "paused", reason: "tool_calls", elapsedMs: 9_000, toolCalls: 20, recentCalls: [] },
      integration: { status: "conflict", files: [{ path: "src/a.ts", change: "modified" }], conflicts: ["src/a.ts"] },
    });
    expect(infoValue(snapshot, "Limits")).toBe("20 tool calls or 60s per attempt");
    expect(infoValue(snapshot, "Paused")).toContain("tool-call checkpoint · 9s · 20 tool calls");
    expect(infoValue(snapshot, "Changes")).toContain("1 file · conflicts: src/a.ts");
  });

  it("uses the active fallback route and separates exact from evidence-only recovery", () => {
    const resumed = run({ attempt: 2, recovery: "exact", activeProvider: "anthropic", activeModel: "fallback" });
    expect(infoValue(resumed, "Model")).toBe("anthropic/fallback");
    expect(infoValue(resumed, "Recovery")).toBe("saved conversation checkpoint");
    expect(infoValue(run({ attempt: 2, recovery: "history" }), "Recovery")).toContain("exact checkpoint unavailable");
  });

  it("shows claims, shared files, kept files and the shared tree for a reverted shared run (4.13)", () => {
    const kept = "Kept 1 files changed by others after this child: src/b.ts.";
    const reverted = run({
      mode: "implement", status: "completed", workspace: sharedTree, claims: ["/workspace/src/extra.ts"], sharedFiles: ["/workspace/package.json"],
      integration: { status: "discarded", files: twoFiles, conflicts: ["src/b.ts"], detail: kept },
    });
    expect(infoValue(reverted, "Workspace")).toBe("/workspace (shared tree)");
    expect(infoValue(reverted, "Claims")).toBe("src/extra.ts");
    expect(infoValue(reverted, "Shared")).toBe("package.json");
    expect(infoValue(reverted, "Kept")).toBe("src/b.ts");
    expect(infoValue(reverted, "Changes")).toBe(`changes reverted · 2 files · ${kept}`);
    expect(infoValue({ ...reverted, integration: { status: "direct", files: twoFiles } }, "Changes"))
      .toBe("edited the shared tree · /subagents discard reverts it · 2 files");
    expect(subagentRunTags({ ...reverted, integration: { status: "direct", files: twoFiles, conflicts: ["src/b.ts"] } }))
      .toContain("edited 2 files · 1 kept");
  });

  it("shows strays of a held worktree run and keeps its conflicts under Changes (4.13)", () => {
    const held = run({ mode: "implement", status: "partial", workspace: worktree, integration: { status: "held", files: twoFiles, strays: ["docs/notes.md"] } });
    expect(infoValue(held, "Strays")).toBe("docs/notes.md");
    expect(infoValue(held, "Workspace")).toBe("/tmp/checkout (isolated worktree of /workspace)");
    const conflict = { ...held, integration: { status: "conflict" as const, files: twoFiles, conflicts: ["src/b.ts"] } };
    expect(infoValue(conflict, "Kept")).toBeUndefined();
    expect(infoValue(conflict, "Changes")).toContain("conflicts: src/b.ts");
    expect(infoValue({ ...held, integration: { status: "discarded", files: twoFiles } }, "Changes")).toBe("changes discarded · 2 files");
  });
});

describe("implementation tags", () => {
  it("tracks isolation while live and integration once settled", () => {
    const workspace = { isolation: "worktree" as const, source: "/workspace", checkout: "/tmp/checkout", cwd: "/tmp/checkout" };
    expect(subagentRunTags(run())).toEqual([]);
    expect(subagentRunTags(run({ mode: "implement", workspace }))).toEqual(["implement", "isolated"]);
    expect(subagentRunTags(run({ mode: "implement", workspace, status: "partial", integration: { status: "held", files: [] } })))
      .toEqual(["implement", "changes held", "/subagents apply|discard"]);
    expect(subagentRunTags(run({
      mode: "implement", workspace, status: "completed", integration: { status: "applied", files: [{ path: "a.ts", change: "added" }] },
    }))).toEqual(["implement", "merged 1 file"]);
  });

  it("tags shared runs, grown claims, held strays and reverts (4.13)", () => {
    const shared = (extra: Partial<SubagentRun> = {}): SubagentRun => run({ mode: "implement", workspace: sharedTree, ...extra });
    const settled = (integration: NonNullable<SubagentRun["integration"]>): SubagentRun => shared({ status: "completed", integration });
    expect(subagentRunTags(shared())).toEqual(["implement", "shared"]);
    expect(subagentRunTags(shared({ claims: ["/workspace/c.ts", "/workspace/d.ts"] }))).toEqual(["implement", "shared", "+2 claimed"]);
    expect(subagentRunTags(run({ mode: "implement", workspace: worktree, status: "partial", integration: { status: "held", files: twoFiles, strays: ["docs/notes.md"] } })))
      .toEqual(["implement", "held · 1 outside scope", "/subagents apply|discard"]);
    expect(subagentRunTags(settled({ status: "direct", files: twoFiles }))).toEqual(["implement", "shared", "edited 2 files"]);
    expect(subagentRunTags(settled({ status: "discarded", files: twoFiles }))).toEqual(["implement", "reverted"]);
    expect(subagentRunTags(settled({ status: "discarded", files: twoFiles, conflicts: ["src/b.ts"] }))).toEqual(["implement", "reverted · 1 kept"]);
    expect(subagentRunTags(run({ mode: "implement", workspace: worktree, status: "completed", integration: { status: "discarded", files: twoFiles } })))
      .toEqual(["implement", "discarded"]);
  });

  it("shows a restored shared run as shared again and a run live elsewhere without actions (R4)", () => {
    const restored = run({
      mode: "implement", workspace: sharedTree, status: "completed",
      integration: { status: "direct", files: twoFiles, detail: "Restored 2 files reverted by discard." },
    });
    expect(subagentRunTags(restored)).toEqual(["implement", "shared", "edited 2 files"]);
    const held = run({ mode: "implement", workspace: worktree, status: "partial", integration: { status: "held", files: twoFiles }, inbox: [{ id: "m1", text: "hi", from: "user", timestamp: 1 }] });
    expect(subagentRunTags(held, 4242)).toEqual(["implement", "elsewhere · pid 4242"]);
    expect(subagentRunTags(run({ status: "stopped" }), 4242)).toEqual(["elsewhere · pid 4242"]);
  });
});

describe("subagent watching", () => {
  it("ticks while live, coalesces updates, and releases its clock and subscription", async () => {
    vi.useFakeTimers();
    let live = true;
    const listeners = new Set<() => void>();
    const changed = vi.fn();
    const notify = (): void => { for (const listener of listeners) listener(); };
    const stop = watchSubagents({
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    }, changed, () => live);
    await vi.advanceTimersByTimeAsync(2000);
    expect(changed).toHaveBeenCalledTimes(2);
    live = false;
    for (let index = 0; index < 5; index += 1) notify();
    await vi.advanceTimersByTimeAsync(100);
    expect(changed).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    live = true;
    notify();
    stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(listeners.size).toBe(0);
  });
});
