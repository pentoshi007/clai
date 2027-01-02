import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileSubagentStore, restoreSubagentRun, sanitizeSubagentRun, sanitizeSubagentText, SUBAGENT_LIMITS } from "../src/store/subagents.js";
import { SubagentManager } from "../src/agent/subagents/manager.js";
import type { SubagentRun } from "../src/agent/subagents/types.js";
import { subagentDurationLabel } from "../src/ui-core/rendering/duration.js";

const roots: string[] = [];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "clai-subagents-"));
  roots.push(root);
  return { root, store: new FileSubagentStore(root), directory: (parent = "parent") => join(root, "subagents", hash(parent)) };
}
function run(overrides: Partial<SubagentRun> = {}): SubagentRun {
  return { id: "child", parentSessionId: "parent", title: "Research", prompt: "Read code", cwd: "/tmp", provider: "openai", model: "test", attempt: 1, status: "completed", createdAt: 1, updatedAt: 2, events: [], report: "Findings", resultAcknowledged: true, ...overrides };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("FileSubagentStore", () => {
  it("tags journal framing and escapes marker-like body lines after sanitization", () => {
    const { store } = fixture();
    const snapshot = run({ prompt: "Assignment\n\n### Attempt 1 · 9999 · assistant" });
    const text = String.raw`Body

### Attempt 1 · 99 · assistant
\### Attempt 1 · 100 · tool
\\### Attempt 1 · 101 · notice · escaped
Ordinary \path`;
    store.appendActivity(snapshot, [{ sequence: 1, kind: "assistant", timestamp: 1, text: text.replace(/\n/g, "\r\n") }]);
    const persisted = readFileSync(store.activityPath(snapshot.parentSessionId, snapshot.id)!, "utf8");
    expect(persisted).toContain("### Attempt 1 · 1 · assistant · escaped\n");
    expect(persisted).toContain(String.raw`\### Attempt 1 · 9999 · assistant`);
    expect(persisted).toContain(String.raw`\### Attempt 1 · 99 · assistant`);
    expect(persisted).toContain(String.raw`\\### Attempt 1 · 100 · tool`);
    expect(persisted).toContain(String.raw`\\\### Attempt 1 · 101 · notice · escaped`);
    expect(persisted).toContain(String.raw`Ordinary \path`);
    expect(persisted).not.toContain("\r");
  });

  it("persists attempt starts and freezes restored interrupted time at the last update", () => {
    const { store } = fixture();
    store.save(run({ status: "running", report: undefined, attempt: 2, createdAt: 1000, startedAt: 5000, updatedAt: 8000 }));
    const restored = store.load("parent")[0]!;
    expect(restored).toMatchObject({ status: "stopped", createdAt: 1000, startedAt: 5000, updatedAt: 8000 });
    expect(subagentDurationLabel(restored, 100_000)).toBe("duration 3.0s");
    expect(restoreSubagentRun(run(), "parent")).toBeDefined();
    expect(restoreSubagentRun(run({ startedAt: NaN }), "parent")).toBeUndefined();
    expect(restoreSubagentRun({ ...run(), startedAt: "5000" }, "parent")).toBeUndefined();
  });

  it("carries a direction queued by an earlier release into the inbox", () => {
    const interrupted = { ...run({ status: "running", report: undefined }), queuedDirection: "Check only the caller" };
    const restored = restoreSubagentRun(interrupted, "parent")!;
    expect(restored).toMatchObject({ status: "stopped", inbox: [{ from: "main", text: "Check only the caller", timestamp: 2 }] });
    expect(restored).not.toHaveProperty("queuedDirection");
    expect(restoreSubagentRun(restored, "parent")?.inbox).toEqual(restored.inbox);
    for (const queuedDirection of ["", " ", 42, "x".repeat(2_001)]) {
      expect(restoreSubagentRun({ ...run(), queuedDirection }, "parent")?.inbox).toBeUndefined();
    }
  });

  it("retains an acknowledged pause past the finished-record limit and rejects invalid handoffs", () => {
    const { store } = fixture();
    const pause = { status: "paused" as const, reason: "time" as const, elapsedMs: 360_000, toolCalls: 2, recentCalls: ["fs.read file.ts"] };
    const paused = run({ status: "paused", report: undefined, pause, deliveredReportChars: 0, lastKnownSummary: { attempt: 1, status: "partial", report: "Prior evidence" } });
    store.save(paused);
    for (let i = 0; i <= SUBAGENT_LIMITS.records; i++) store.save(run({ id: `done-${i}`, updatedAt: i + 3 }));
    expect(store.load("parent").find((record) => record.id === paused.id)).toMatchObject({ pause, resultAcknowledged: true });
    for (const invalid of [{ toolCalls: -1 }, { elapsedMs: 0.5 }, { reason: "finished" }, { recentCalls: ["a", "b", "c"] }]) {
      expect(restoreSubagentRun({ ...paused, pause: { ...pause, ...invalid } }, "parent")).toBeUndefined();
    }
    expect(restoreSubagentRun({ ...paused, pause: undefined }, "parent")).toBeUndefined();
    expect(restoreSubagentRun({ ...paused, deliveredReportChars: 1 }, "parent")).toBeUndefined();
    expect(restoreSubagentRun({ ...paused, status: "running" }, "parent")).toBeUndefined();
  });

  it("round-trips held strays and rejects malformed stray lists", () => {
    const { store } = fixture();
    const workspace = { isolation: "worktree" as const, source: "/repo", checkout: "/data/worktrees/x/child", cwd: "/data/worktrees/x/child", base: "a".repeat(40) };
    const integration = { status: "held" as const, files: [{ path: "src/b/two.ts.snap", change: "added" as const }], strays: ["src/b/two.ts.snap"] };
    store.save(run({ mode: "implement", scope: ["/repo/src/a"], workspace, integration }));
    expect(store.load("parent")[0]?.integration).toEqual(integration);
    expect(restoreSubagentRun({ ...run(), workspace, integration: { ...integration, strays: [""] } }, "parent")).toBeUndefined();
    expect(restoreSubagentRun({ ...run(), workspace, integration: { ...integration, strays: "src/b" } }, "parent")).toBeUndefined();
  });

  it("round-trips worktree isolation, keeps it for runs saved with a worktree workspace, and rejects unknown values", () => {
    const { store } = fixture();
    const workspace = { isolation: "worktree" as const, source: "/repo", checkout: "/data/worktrees/x/child", cwd: "/data/worktrees/x/child", base: "a".repeat(40) };
    store.save(run({ id: "requested", mode: "implement", scope: ["/repo/src/a"], isolation: "worktree" }));
    store.save(run({ id: "legacy", mode: "implement", scope: ["/repo/src/b"], workspace }));
    store.save(run({ id: "default", mode: "implement", scope: ["/repo/src/c"], isolation: "shared" }));
    const loaded = new Map(store.load("parent").map((entry) => [entry.id, entry]));
    expect(loaded.get("requested")?.isolation).toBe("worktree");
    expect(loaded.get("legacy")?.isolation).toBe("worktree");
    expect(loaded.get("default")).not.toHaveProperty("isolation");
    expect(restoreSubagentRun({ ...run(), mode: "implement", scope: ["/repo/src/a"], isolation: "copy" }, "parent")).toBeUndefined();
    expect(restoreSubagentRun({ ...run(), isolation: "worktree" }, "parent")).toBeUndefined();
  });

  it("loads records saved by 6.5.0, round-trips the new fields, and answers discard of a journal-less shared run", async () => {
    const fixture6 = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/subagents/${name}`, import.meta.url), "utf8")) as SubagentRun;
    const shared = restoreSubagentRun(fixture6("6.5.0-shared-run.json"), "session-shared");
    const held = restoreSubagentRun(fixture6("6.5.0-held-worktree-run.json"), "session-held");
    expect(shared).toMatchObject({ status: "completed", workspace: { isolation: "shared" }, integration: { status: "direct" } });
    expect(shared).not.toHaveProperty("isolation");
    expect(held).toMatchObject({ status: "partial", isolation: "worktree", integration: { status: "held", files: [{ path: "src/auth/login.ts" }] } });
    expect(restoreSubagentRun({ ...fixture6("6.5.0-shared-run.json"), status: "archived" }, "session-shared")).toBeUndefined();
    const { store } = fixture();
    const extended = { ...shared!, parentSessionId: "parent", fixedScope: true, sharedFiles: ["/work/plain-project/src/index.ts"], claims: ["/work/plain-project/src/util.ts"] };
    store.save(extended);
    expect(store.load("parent")[0]).toMatchObject({ fixedScope: true, sharedFiles: extended.sharedFiles, claims: extended.claims });
    const manager = new SubagentManager("parent", { store, worker: async () => "unused" });
    try {
      await expect(manager.integrate(shared!.id, "discard")).rejects.toThrow("This run has no change journal; nothing to revert.");
    } finally {
      manager.dispose();
    }
  });

  it("round-trips a chosen model and effort and drops malformed ones", () => {
    const { store } = fixture();
    const choices = { chosenRoute: { provider: "openai" as const, model: "chosen" }, chosenThinking: { enabled: true, effort: "high" as const } };
    store.save(run(choices));
    expect(store.load("parent")[0]).toMatchObject(choices);
    const strays = [...Array.from({ length: 513 }, (_, index) => `extra-${index}.ts`), "extra\r.ts"];
    const withStrays = sanitizeSubagentRun(run({
      mode: "implement",
      scope: ["/tmp/a"],
      integration: { status: "held", files: [], strays },
    }));
    expect(withStrays.integration?.strays).toEqual(strays);
    expect(restoreSubagentRun(JSON.parse(JSON.stringify(withStrays)), "parent")?.integration?.strays).toEqual(strays);
    const malformed = restoreSubagentRun({ ...run(), chosenRoute: { provider: "openai", model: "" }, chosenThinking: { enabled: true, effort: "unknown" } }, "parent");
    expect(malformed).toMatchObject({ id: "child" });
    expect(malformed).not.toHaveProperty("chosenRoute");
    expect(malformed).not.toHaveProperty("chosenThinking");
  });

  it("round-trips the active model route and bounds malformed route fields", () => {
    const { store } = fixture();
    store.save(run({ activeProvider: "bynara", activeModel: "active-model" }));
    expect(store.load("parent")[0]).toMatchObject({
      activeProvider: "bynara",
      activeModel: "active-model",
    });

    const bounded = sanitizeSubagentRun(
      run({ activeProvider: "p".repeat(200), activeModel: "m".repeat(300) }),
    );
    expect(bounded.activeProvider).toHaveLength(128);
    expect(bounded.activeModel).toHaveLength(256);

    expect(
      restoreSubagentRun(
        run({ activeProvider: "p".repeat(129), activeModel: "m".repeat(257) }),
        "parent",
      ),
    ).toBeUndefined();
    expect(
      restoreSubagentRun(
        { ...run(), activeProvider: 42, activeModel: false },
        "parent",
      ),
    ).toBeUndefined();
  });

  it("round-trips generated session IDs without changing content redaction", () => {
    const { store } = fixture();
    const parentSessionId = "sess-mtwvqvsk-abcdef";
    store.save(run({ parentSessionId, prompt: "Inspect sk-secretvalue" }));
    expect(store.load(parentSessionId)[0]).toMatchObject({ parentSessionId, prompt: "Inspect sk-••••••" });
    expect(sanitizeSubagentText(parentSessionId)).toBe("sess-mtwvqvsk-••••••");
    expect(() => store.save(run({ parentSessionId: "sk-secretvalue" }))).toThrow("Invalid subagent record");
  });

  it("atomically stores private redacted records in parent-separated hashed directories", () => {
    const { store, directory } = fixture();
    store.save(run({ title: "\x1b[31mResearch\x1b[0m", prompt: "sk-secretprompt", context: "password=private", report: "sk-secretreport\x1b]52;c;attack\x07", events: [{ kind: "tool", text: "Authorization: Bearer secretvalue", sequence: 1, timestamp: 1 }] }));
    store.save(run({ parentSessionId: "another", report: "Other parent findings" }));
    const files = readdirSync(directory());
    expect(files).toEqual([`${hash("child")}.json`]);
    const content = readFileSync(join(directory(), files[0]!), "utf8");
    expect(content).not.toMatch(/secretprompt|secretreport|private|secretvalue|attack/);
    expect(content).not.toContain("\\u001b");
    expect(store.load("parent")[0]).toMatchObject({ title: "Research", report: "sk-••••••" });
    expect(store.load("another")[0]?.report).toBe("Other parent findings");
    if (process.platform !== "win32") {
      expect(statSync(directory()).mode & 0o777).toBe(0o700);
      expect(statSync(join(directory(), files[0]!)).mode & 0o777).toBe(0o600);
    }
    store.remove("parent");
    expect(store.load("parent")).toEqual([]);
    expect(store.load("another")).toHaveLength(1);
  });

  it("restores running and stopping records as interrupted, never completed", () => {
    const { store } = fixture();
    store.save(run({ status: "running", report: undefined }));
    store.save(run({ id: "stopping", status: "stopping", report: undefined }));
    for (const restored of store.load("parent")) {
      expect(restored.status).toBe("stopped");
      expect(restored.error).toMatch(/Interrupted/);
      expect(restored.report).toBeUndefined();
      expect(restored.events.at(-1)?.text).toMatch(/restart explicitly/);
    }
  });

  it("retains partial status and exposes history recovery rather than a nonexistent exact checkpoint", () => {
    const { store, directory } = fixture();
    const report = "Status: partial\nBounded prior-attempt findings";
    store.save({ ...run({ status: "partial", report, recovery: "exact" }), checkpoint: { messages: [{ content: "private provider artifact" }] } } as SubagentRun);
    expect(store.load("parent")[0]).toMatchObject({ status: "partial", report, recovery: "history" });
    expect(readFileSync(join(directory(), `${hash("child")}.json`), "utf8")).not.toMatch(/checkpoint|messages|private provider artifact/);
    store.save(run({ id: "fresh", events: [], report: undefined, recovery: "exact" }));
    expect(store.load("parent").find((child) => child.id === "fresh")?.recovery).toBe("fresh");
  });

  it("ignores corrupt, oversized, cross-parent, symlinked, and mismatched records", () => {
    const { root, store, directory } = fixture();
    store.save(run());
    const file = (id: string) => join(directory(), `${hash(id)}.json`);
    writeFileSync(file("corrupt"), "{");
    writeFileSync(file("oversized"), "");
    truncateSync(file("oversized"), 6 * (2 * SUBAGENT_LIMITS.report + SUBAGENT_LIMITS.chars) + 65_537);
    writeFileSync(file("foreign"), JSON.stringify(run({ id: "foreign", parentSessionId: "elsewhere" })));
    writeFileSync(file("mismatch"), JSON.stringify(run({ id: "different" })));
    writeFileSync(file("invalid"), JSON.stringify(run({ id: "invalid", events: [{ kind: "tool", text: "x", timestamp: 1, sequence: -1 }] })));
    const outside = join(root, "outside.json");
    writeFileSync(outside, JSON.stringify(run({ id: "link" })));
    symlinkSync(outside, file("link"));
    expect(store.load("parent").map((child) => child.id)).toEqual(["child"]);
  });

  it("rejects symlinked parent directories without touching their target", () => {
    const { root, store, directory } = fixture();
    store.save(run());
    const original = readFileSync(join(directory(), `${hash("child")}.json`), "utf8");
    const link = join(root, "subagents", hash("linked"));
    symlinkSync(directory(), link, "dir");
    expect(() => store.save(run({ parentSessionId: "linked" }))).toThrow(/Unsafe/);
    expect(() => store.remove("linked")).toThrow(/Unsafe/);
    expect(readFileSync(join(directory(), `${hash("child")}.json`), "utf8")).toBe(original);
  });

  it("retains at most 24 children and bounds restored event text", () => {
    const { store, directory } = fixture();
    for (let index = 0; index < 40; index++) store.save(run({ id: `child-${index}`, updatedAt: index }));
    expect(readdirSync(directory())).toHaveLength(24);
    expect(store.load("parent")).toHaveLength(24);
    const events = Array.from({ length: 96 }, (_, sequence) => ({ kind: "assistant" as const, sequence, timestamp: 1, text: "x".repeat(6000) }));
    store.save(run({ id: "large", events, report: "r".repeat(24000) }));
    const restored = store.load("parent").find((child) => child.id === "large")!;
    expect(restored).toBeDefined();
    expect(restored.events.reduce((sum, event) => sum + event.text.length, 0)).toBeLessThan(128000);
    expect(restored.report).toBe("r".repeat(24000));
  });

  it("stores completed evidence once and reconstructs an identical summary without leaking raw data", () => {
    const { store, directory } = fixture();
    const report = "Unique evidence: src/worker.ts:42";
    const record = run({ report, lastKnownSummary: { attempt: 1, status: "completed", report }, maxToolCalls: 12, maxRuntimeMs: 120_000 });
    store.save(record);
    const json = readFileSync(join(directory(), `${hash(record.id)}.json`), "utf8");
    expect(json.match(/Unique evidence/g)).toHaveLength(1);
    expect(store.load("parent")[0]).toMatchObject({ report, lastKnownSummary: record.lastKnownSummary, maxToolCalls: 12, maxRuntimeMs: 120_000 });
    expect(restoreSubagentRun({ ...record, maxToolCalls: 151 }, "parent")).toBeUndefined();
    expect(restoreSubagentRun({ ...record, maxToolCalls: 0 }, "parent")).toBeUndefined();
  });

  it("retains large reports independently of bounded activity history", () => {
    const { store, directory } = fixture();
    const report = `Verified evidence\n${'"\\é\n'.repeat(300_000)}\nFinal citation: src/worker.ts:42\npassword=private`;
    const expected = sanitizeSubagentText(report);
    const events = [{ kind: "tool" as const, text: "Read src/worker.ts:42", sequence: 1, timestamp: 1 }];
    store.save(run({ report, events }));
    expect(statSync(join(directory(), `${hash("child")}.json`)).size).toBeGreaterThan(1_048_576);
    const restored = store.load("parent")[0]!;
    expect(restored.report).toBe(expected);
    expect(restored.report).toContain("Final citation: src/worker.ts:42");
    expect(restored.report).not.toContain("private");
    expect(restored.events).toEqual(events);
    expect(sanitizeSubagentRun(restored).report).toBe(expected);
  });

  it("rejects oversized reports rather than silently truncating evidence", () => {
    const { store } = fixture();
    store.save(run({ report: "Retained report" }));
    const report = "😀".repeat(SUBAGENT_LIMITS.report / 4 + 1);
    expect(report.length).toBeLessThan(SUBAGENT_LIMITS.report);
    expect(() => sanitizeSubagentRun(run({ report }))).toThrow("storage safety limit");
    expect(() => store.save(run({ report }))).toThrow("Invalid subagent record");
    expect(restoreSubagentRun(run({ report }), "parent")).toBeUndefined();
    expect(store.load("parent")[0]!.report).toBe("Retained report");
  });

  it("persists immutable sanitized follow-ups without unexpected fields", () => {
    const { store, directory } = fixture();
    const followup = { prompt: "Inspect the caller\x1b[31m", context: "api_key=private-token", extra: "hidden secret" };
    store.save(run({ followup }));
    followup.prompt = "Changed after saving";
    const persisted = readFileSync(join(directory(), `${hash("child")}.json`), "utf8");
    expect(persisted).not.toMatch(/private-token|hidden secret|Changed after saving/);
    const restored = store.load("parent")[0]!;
    expect(restored.followup).toEqual({ prompt: "Inspect the caller", context: "api_key=[redacted]" });
    expect(Object.isFrozen(restored.followup)).toBe(true);
    expect(sanitizeSubagentRun(restored).followup).toEqual(restored.followup);
  });

  it.each([
    null, [], "prompt", 1, {}, { prompt: 1 }, { context: false },
    { prompt: "" }, { context: " " }, { prompt: "\x1b[31m" },
    { prompt: "x".repeat(SUBAGENT_LIMITS.prompt + 1) },
    { context: "x".repeat(SUBAGENT_LIMITS.context + 1) },
  ])("rejects invalid persisted follow-ups ($#)", (followup) => {
    const { store } = fixture();
    const value = { ...run(), followup };
    expect(restoreSubagentRun(value, "parent")).toBeUndefined();
    expect(() => store.save(value as SubagentRun)).toThrow("Invalid subagent record");
  });

  it.each([{ prompt: "Inspect the caller" }, { context: "The caller changed" }])("restores optional follow-up fields (%j)", (followup) => {
    const { store } = fixture();
    store.save(run({ followup, status: "running" }));
    expect(store.load("parent")[0]).toMatchObject({ status: "stopped", followup });
  });

  it("budgets durable follow-up instructions before retaining event text", () => {
    const source = run({
      followup: { prompt: "p".repeat(SUBAGENT_LIMITS.prompt), context: "c".repeat(SUBAGENT_LIMITS.context) },
      events: [{ kind: "tool", sequence: 1, timestamp: 1, text: "e".repeat(SUBAGENT_LIMITS.chars) }],
    });
    const withFollowup = sanitizeSubagentRun(source);
    const withoutFollowup = sanitizeSubagentRun({ ...source, followup: undefined });
    expect(withFollowup.followup).toEqual(source.followup);
    expect(withoutFollowup.events[0]!.text.length - withFollowup.events[0]!.text.length).toBe(SUBAGENT_LIMITS.prompt + SUBAGENT_LIMITS.context);
    const { store } = fixture();
    store.save(source);
    expect(store.load("parent")[0]!.followup).toEqual(source.followup);
  });

  it("drops unexpected fields rather than persisting extra secret data", () => {
    const { store, directory } = fixture();
    store.save({ ...run(), unexpected: "hidden secret" } as SubagentRun);
    expect(readFileSync(join(directory(), `${hash("child")}.json`), "utf8")).not.toContain("hidden secret");
  });

  it("redacts quoted credentials, partial streamed values, private keys, and basic authentication", () => {
    const text = '{"api_key":"privatekey", "password": "privatepassword"}\naccess_token=privatetoken\nAuthorization: Basic privatebasic\nws-shortsecret\n-----BEGIN RSA PRIVATE KEY-----\nprivatepem';
    expect(sanitizeSubagentText(text)).not.toMatch(/privatekey|privatepassword|privatetoken|privatebasic|shortsecret|privatepem/);
    expect(sanitizeSubagentText('{"client_secret":"partialvalue')).not.toContain("partialvalue");
    expect(sanitizeSubagentText(sanitizeSubagentText(text))).toBe(sanitizeSubagentText(text));
  });

  it("rejects credential-like identifiers rather than exposing them as metadata", () => {
    const { store } = fixture();
    expect(() => store.save(run({ parentSessionId: "sk-privateparent" }))).toThrow(/Invalid/);
    expect(() => store.save(run({ id: "sk-privatechild" }))).toThrow(/Invalid/);
  });

  it("retains active records separately from settled history", () => {
    const { store, directory } = fixture();
    store.save(run({ id: "active", status: "running", updatedAt: 0, report: undefined }));
    store.save(run({ id: "stopping", status: "stopping", updatedAt: 0, report: undefined }));
    for (let index = 0; index < 35; index++) store.save(run({ id: `done-${index}`, updatedAt: index + 1 }));
    expect(readdirSync(directory())).toHaveLength(26);
    const restored = store.load("parent");
    expect(restored.find((child) => child.id === "active")?.status).toBe("stopped");
    expect(restored.find((child) => child.id === "stopping")?.status).toBe("stopped");
    expect(restored.some((child) => child.id === "done-0")).toBe(false);
  });

  it("restores all retained history when a live manager reaches capacity", async () => {
    const { store } = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(123);
    const manager = new SubagentManager("parent", {
      store,
      worker: async ({ run, signal }) => {
        if (run.title !== "Active") return "Complete";
        return new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("Late"), { once: true }));
      },
    });
    try {
      manager.setEnabled(true);
      const active = manager.start({ ...run(), title: "Active" });
      for (let index = 0; index < 23; index++) {
        await manager.wait(manager.start({ ...run(), title: `Completed ${index}`, prompt: `Task ${index}` }).id);
      }
      await manager.wait(manager.start({ ...run(), prompt: "Another task" }).id);
      const restored = store.load("parent");
      expect(restored.map((child) => child.id).sort()).toEqual(manager.list().map((child) => child.id).sort());
      expect(restored.find((child) => child.id === active.id)?.status).toBe("stopped");
    } finally {
      manager.dispose();
      clock.mockRestore();
    }
  });

  it("restores every interrupted assignment even above the history retention count", () => {
    const { store, directory } = fixture();
    for (let index = 0; index < 30; index++) store.save(run({ id: `active-${index}`, status: "running", report: undefined }));
    expect(readdirSync(directory())).toHaveLength(30);
    const manager = new SubagentManager("parent", { store });
    try {
      expect(manager.list()).toHaveLength(30);
      expect(manager.list().every((child) => child.status === "stopped")).toBe(true);
      expect(manager.pendingResults()).toHaveLength(30);
    } finally {
      manager.dispose();
    }
  });
});
