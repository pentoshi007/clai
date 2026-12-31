import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentEventAdapter } from "../../src/app/adapters/agent-event-adapter.js";
import { asSessionId, asTurnId } from "../../src/app/events/app-event.js";
import { OutputSpool } from "../../src/app/events/event-buffer.js";
import { createCountingIdFactory, EventSequencer } from "../../src/app/events/sequencer.js";
import { resolveSubagentThinking } from "../../src/agent/subagents/reasoning.js";
import { assignmentMessage } from "../../src/agent/subagents/worker-history.js";
import { highestReasoningPreference } from "../../src/llm/lowest-reasoning.js";
import { shellFilesystemEffects } from "../../src/safety/shell-filesystem-effects.js";
import { permissionShellSyntax } from "../../src/safety/shell-permission-words.js";
import { SUPERMAN_HIDDEN_END, SUPERMAN_HIDDEN_START } from "../../src/skills/superman-auto.js";
import { TranscriptStore } from "../../src/ui-core/state/transcript-store.js";
import { toolUsageLabel } from "../../src/ui-core/rendering/tool-usage-label.js";
import { formatToolArgs } from "../../src/agent/parser/arg-formatting.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("shell redirect and fd parsing", () => {
  it("strips attached fd digits before redirections and splits subshell parentheses", () => {
    const copied = shellFilesystemEffects("cp $R/evidence/p3-probe1.txt evidence/p3-probe1.txt 2>&1; ls -l evidence/p3-probe1.txt 2>&1", "/tmp/work");
    expect(copied.writes.map((entry) => entry.path)).toEqual(["evidence/p3-probe1.txt"]);

    const subshell = shellFilesystemEffects("mkdir -p evidence/recon surfaces 2>/dev/null)", "/tmp/work");
    expect(subshell.writes.map((entry) => ({ path: entry.path, mkdir: entry.mkdir }))).toEqual([
      { path: "evidence/recon", mkdir: true },
      { path: "surfaces", mkdir: true },
    ]);

    const echoed = shellFilesystemEffects("echo 2 > out.txt", "/tmp/work");
    expect(echoed.writes.map((entry) => entry.path)).toEqual(["out.txt"]);
    expect(permissionShellSyntax("echo 2 > out.txt").segments[0]?.words.map((word) => word.value)).toEqual(["echo", "2", ">", "out.txt"]);

    const combined = shellFilesystemEffects("echo hi &> evidence/out.txt", "/tmp/work");
    expect(combined.writes.map((entry) => entry.path)).toEqual(["evidence/out.txt"]);
  });
});

describe("subagent reasoning effort", () => {
  it("matches main effort on the same provider and model without leaking ultra, and picks highest otherwise", () => {
    expect(resolveSubagentThinking({
      provider: "openai", model: "gpt-5",
      mainProvider: "openai", mainModel: "gpt-5",
      mainThinking: { enabled: true, effort: "medium", ultra: true },
    })).toEqual({ enabled: true, effort: "medium" });

    expect(resolveSubagentThinking({
      provider: "openai", model: "gpt-5",
      mainProvider: "openai", mainModel: "gpt-5-mini",
      mainThinking: { enabled: true, effort: "low" },
    })).toEqual(highestReasoningPreference("openai", "gpt-5"));

    expect(resolveSubagentThinking({
      provider: "anthropic", model: "claude-sonnet-4-5",
      mainProvider: "openai", mainModel: "gpt-5",
      mainThinking: { enabled: false, effort: "none" },
    })).toEqual(highestReasoningPreference("anthropic", "claude-sonnet-4-5"));

    expect(resolveSubagentThinking({
      provider: "openai", model: "gpt-5",
      mainProvider: "openai", mainModel: "gpt-5",
      mainThinking: { enabled: true, effort: "low" },
      chosenThinking: { enabled: true, effort: "high" },
    })).toEqual({ enabled: true, effort: "high" });
  });
});

describe("hacker workspace snapshot and hidden skill markers", () => {
  it("includes existing targetDir files and writable boundaries without mutating run.prompt", () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-ws-"));
    dirs.push(targetDir);
    mkdirSync(join(targetDir, "surfaces"), { recursive: true });
    mkdirSync(join(targetDir, "evidence"), { recursive: true });
    mkdirSync(join(targetDir, "findings"), { recursive: true });
    writeFileSync(join(targetDir, "scope.md"), "scope");
    writeFileSync(join(targetDir, "ledger.md"), "ledger");
    writeFileSync(join(targetDir, "surfaces", "S-001-home.md"), "surface");
    writeFileSync(join(targetDir, "evidence", "p1.txt"), "ev");
    writeFileSync(join(targetDir, "findings", "CAND-login.md"), "cand");

    const input: SubagentWorkerInput = {
      run: {
        id: "child-1", parentSessionId: "parent-1", title: "Test auth", prompt: "Audit /login",
        cwd: targetDir, targetDir, provider: "openai", model: "gpt-5", role: "hacker_tester",
        attempt: 1, status: "running", createdAt: 1, updatedAt: 1, events: [],
      },
      signal: new AbortController().signal,
      emit: () => undefined,
    };
    const message = assignmentMessage(input, targetDir);
    expect(message).toContain("[Existing files in targetDir]");
    expect(message).toContain("scope.md");
    expect(message).toContain("surfaces/: S-001-home.md");
    expect(message).toContain("evidence/: p1.txt");
    expect(message).toContain("findings/: CAND-login.md");
    expect(message).toContain("[Writable paths]");
    expect(message).toContain("findings/ drafts (except F-NN*)");
    expect(message).not.toContain(SUPERMAN_HIDDEN_START);
    expect(message).not.toContain(SUPERMAN_HIDDEN_END);
    expect(input.run.prompt).toBe("Audit /login");
  });
});

describe("subagent foreground shell events and labels", () => {
  it("tracks foreground-shell job ids in a subagent transcript for ctrl+B backgrounding", () => {
    const transcript = new TranscriptStore();
    const spool = new OutputSpool(4096);
    const sequencer = new EventSequencer(asSessionId("parent:subagent:sa-1"), createCountingIdFactory("sa-1-"));
    const adapter = new AgentEventAdapter(sequencer, spool, (event) => transcript.dispatch(event));
    adapter.setTurn(asTurnId("sa-1:1"));
    adapter.ingest({ type: "turn-start", prompt: "Run check" });
    adapter.ingest({ type: "tool-call", id: "tool-1", name: "shell.exec", argsDisplay: "sleep 10" });
    adapter.ingest({ type: "tool-start", id: "tool-1" });
    adapter.ingest({ type: "foreground-shell", toolEventId: "tool-1", jobId: "fg-42" });

    const state = transcript.getState();
    expect(state.foregroundShellItemId).toBeDefined();
    const item = state.byId.get(state.foregroundShellItemId!);
    expect(item?.kind === "tool" ? item.foregroundJobId : undefined).toBe("fg-42");
  });

  it("formats reviewDone and orchestration.status labels and arguments cleanly", () => {
    expect(toolUsageLabel("subagent.reviewDone")).toBe("Reviewed agent");
    expect(toolUsageLabel("orchestration.status")).toBe("Orchestration status");
    expect(formatToolArgs({ name: "subagent.reviewDone", args: { id: "hk-1", verdict: "accepted" } })).toBe("hk-1 · accepted");
    expect(formatToolArgs({ name: "orchestration.status", args: {} })).toBe("");
  });
});
