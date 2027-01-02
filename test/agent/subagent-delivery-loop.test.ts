import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompletionRequest, CompletionResult } from "../../src/types.js";
import { runAgent, createSessionPolicy } from "../../src/modes/agent.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { useSubagentProject } from "../helpers/subagent-project-hooks.js";

const projectCwd = useSubagentProject();
const stream = vi.hoisted(() => vi.fn());

vi.mock("../../src/llm/router.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/llm/router.js")>(),
  streamWithProvider: (request: CompletionRequest, onToken: (text: string) => void) => stream(request, onToken),
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => undefined }));

const managers: SubagentManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  stream.mockReset();
});

describe("parent turn subagent delivery", () => {
  it.each(["stop", "continue"] as const)("delivers a pause and lets the parent %s the same child", async (decision) => {
    const route = { provider: "openai" as const, model: "gpt-4o-mini" };
    const direction = "Verify only the export in index.ts, then report.";
    const manager = new SubagentManager(`decision-loop-${decision}`, { worker: async (input) => {
      if (input.run.attempt === 1) return { status: "paused", reason: "time", elapsedMs: 360_000, toolCalls: 31, recentCalls: ["fs.read index.ts"] };
      expect(input.followup?.prompt).toBe(direction);
      return "Verified the remaining export.";
    } });
    managers.push(manager);
    manager.setEnabled(true);
    const { id } = manager.start({ ...route, title: "Research", prompt: "Inspect the export", cwd: projectCwd });
    expect((await manager.wait(id)).status).toBe("paused");
    const session = createSessionPolicy(manager.parentSessionId);
    session.subagents = manager;
    let issued = false;
    stream.mockImplementation(async (request: CompletionRequest): Promise<CompletionResult> => {
      if (issued) return { ...route, text: "Decision applied.", finishReason: "stop" };
      const notice = request.messages.find((message) => message.content.includes("Paused, not failed."));
      expect(notice?.content).toContain("31 tool calls");
      expect(notice?.content).toContain("fs.read index.ts");
      issued = true;
      const tool = decision === "stop" ? { name: "subagent.stop", args: { id, attempt: 1 } }
        : { name: "subagent.send", args: { id, message: direction } };
      return { ...route, text: "", finishReason: "tool_calls", toolCalls: [{ id: "decision", ...tool }] };
    });
    expect(await runAgent("Resolve the paused research assignment.", { ...route, session, maxSteps: 6 })).toBe("Decision applied.");
    expect(manager.get(id)).toMatchObject(decision === "stop" ? { status: "stopped", attempt: 1 } : { status: "completed", attempt: 2, report: "Verified the remaining export." });
    expect(manager.pendingResults()).toEqual([]);
    expect(stream.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it.each(["completed", "error"] as const)("suspends a premature final answer until the child is %s", async (status) => {
    let settle: (() => void) | undefined;
    let childSignal: AbortSignal | undefined;
    const manager = new SubagentManager(`delivery-loop-${status}`, {
      worker: (input) => new Promise<string>((resolve, reject) => {
        childSignal = input.signal;
        settle = () => status === "completed" ? resolve("Verified delegated finding") : reject(new Error("Delegated provider failed"));
      }),
    });
    managers.push(manager);
    manager.setEnabled(true);
    manager.start({ title: "Research", prompt: "Inspect the delegated implementation", provider: "openai", model: "gpt-4o-mini", cwd: projectCwd });
    const session = createSessionPolicy(manager.parentSessionId);
    session.subagents = manager;
    let delivered = false;
    stream.mockImplementation(async (request: CompletionRequest, onToken: (text: string) => void): Promise<CompletionResult> => {
      const evidence = request.messages.find((message) => message.content.startsWith("Read-only subagent result arrived."));
      if (!evidence) {
        settle!();
        return { provider: "openai", model: "gpt-4o-mini", text: "Waiting for the delegated investigation.", finishReason: "stop" };
      }
      delivered = true;
      expect(evidence.content).toContain(status === "completed" ? "Verified delegated finding" : "Delegated provider failed");
      onToken("The delegated investigation has settled.");
      return { provider: "openai", model: "gpt-4o-mini", text: "The delegated investigation has settled.", finishReason: "stop" };
    });
    const answer = await runAgent("Explain the delegated implementation once its research finishes.", {
      session,
      provider: "openai",
      model: "gpt-4o-mini",
      maxSteps: 6,
    });
    expect(delivered).toBe(true);
    expect(answer).toBe("The delegated investigation has settled.");
    expect(stream.mock.calls.length).toBeLessThanOrEqual(4);
    expect(childSignal?.aborted).toBe(false);
    expect(manager.pendingResults()).toEqual([]);
  });
});
