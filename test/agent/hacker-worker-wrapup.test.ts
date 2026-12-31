import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionResult } from "../../src/types.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";

const streamMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/llm/router.js", () => ({
  streamWithProvider: streamMock,
}));

vi.mock("../../src/llm/capability/tool-dialect.js", () => ({
  resolveToolDialect: () => "none",
}));

import { runSubagent } from "../../src/agent/subagents/worker.js";

const dirs: string[] = [];

const partialReport = [
  "Status: partial", "## Summary", "Flushed discoveries.", "## Findings", "No confirmed findings",
  "## Coverage", "Partial coverage", "## Files", "shard notes", "## Debrief",
  "FALSIFIED_CLAIMS:", "OBSERVED_DELTAS:", "ADJACENT_PIVOTS:", "SPINOFF_SURFACES:", "CREATED_FILES:",
].join("\n");

const completeReport = [
  "Status: complete", "## Summary", "Finished testing.", "## Findings", "No findings",
  "## Coverage", "All assigned surfaces tested", "## Files", "shard notes", "## Debrief",
  "FALSIFIED_CLAIMS:", "OBSERVED_DELTAS:", "ADJACENT_PIVOTS:", "SPINOFF_SURFACES:", "CREATED_FILES:",
].join("\n");

function completion(request: { provider: string; model: string }, text: string): CompletionResult {
  return { provider: request.provider as CompletionResult["provider"], model: request.model, text, finishReason: "stop" } as CompletionResult;
}

function workerInput(targetDir: string, maxToolCalls: number, sendToMain = vi.fn()): SubagentWorkerInput {
  return {
    run: {
      id: "worker-run-1", parentSessionId: "wrapup-parent", title: "Tester", prompt: "Test assigned scope",
      cwd: targetDir, targetDir, provider: "openai", model: "test-model", attempt: 1, status: "running",
      recovery: "fresh", createdAt: 1, startedAt: 1, updatedAt: 1, events: [], role: "hacker_tester",
      maxToolCalls, targetScope: {
        surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/"], vulnFamilies: ["idor"],
        accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
      },
    },
    signal: new AbortController().signal,
    emit: () => undefined,
    sendToMain,
  };
}

beforeEach(() => {
  streamMock.mockReset();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("hacker worker wrap-up and protocol recovery", () => {
  it("runs the forced wrap-up write budget and still reaches the report round with exact shard paths", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-wrap-"));
    dirs.push(targetDir);
    const sendToMain = vi.fn();
    const requests: { messages: { role: string; content: string }[] }[] = [];
    streamMock
      .mockImplementationOnce(async (request: { provider: string; model: string; messages: { role: string; content: string }[] }) => {
        requests.push(request);
        const calls = [1, 2, 3].map((n) => `\`\`\`tool\n${JSON.stringify({ name: "main.send", args: { message: `fact ${n}` } })}\n\`\`\``);
        return completion(request, calls.join("\n"));
      })
      .mockImplementationOnce(async (request: { provider: string; model: string; messages: { role: string; content: string }[] }) => {
        requests.push(request);
        return completion(request, partialReport);
      });

    const result = await runSubagent(workerInput(targetDir, 3, sendToMain));
    const runDir = join(targetDir, ".clai-orchestration", "runs", "worker-run-1");
    expect(typeof result).toBe("string");
    expect(result).toContain("Status: partial");
    expect(sendToMain).toHaveBeenCalledTimes(3);
    expect(streamMock).toHaveBeenCalledTimes(2);
    const wrapUpPrompt = requests[0]?.messages.at(-1)?.content ?? "";
    expect(wrapUpPrompt).toContain(runDir);
    expect(wrapUpPrompt).toContain("debrief-a1.json");
    expect(wrapUpPrompt).not.toContain("<childId>");
  });

  it("recovers from a hallucinated excluded fenced tool without killing the attempt", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-deny-"));
    dirs.push(targetDir);
    const seenMessages: { role: string; content: string }[][] = [];
    streamMock
      .mockImplementationOnce(async (request: { provider: string; model: string; messages: { role: string; content: string }[] }) => {
        seenMessages.push(request.messages.map((message) => ({ role: message.role, content: message.content })));
        return completion(request, `\`\`\`tool\n${JSON.stringify({ name: "plan.create", args: { goal: "x", tasks: ["y"] } })}\n\`\`\``);
      })
      .mockImplementationOnce(async (request: { provider: string; model: string; messages: { role: string; content: string }[] }) => {
        seenMessages.push(request.messages.map((message) => ({ role: message.role, content: message.content })));
        return completion(request, completeReport);
      });

    const result = await runSubagent(workerInput(targetDir, 50));
    expect(result).toContain("Status: complete");
    expect(streamMock).toHaveBeenCalledTimes(2);
    const secondTurn = seenMessages[1]?.map((message) => message.content).join("\n") ?? "";
    expect(secondTurn).toContain("Tool denied: plan.create");
  });

  it("recovers from malformed fenced JSON during a hacker attempt", async () => {
    const targetDir = mkdtempSync(join(tmpdir(), "clai-malformed-"));
    dirs.push(targetDir);
    streamMock
      .mockImplementationOnce(async (request: { provider: string; model: string }) => completion(request, "```tool\n{\"name\":\n```"))
      .mockImplementationOnce(async (request: { provider: string; model: string }) => completion(request, completeReport));

    const result = await runSubagent(workerInput(targetDir, 50));
    expect(result).toContain("Status: complete");
    expect(streamMock).toHaveBeenCalledTimes(2);
  });
});
