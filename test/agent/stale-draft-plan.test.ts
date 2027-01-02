import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "../../src/agent/events.js";
import { runAgentTurn } from "../../src/agent/runner.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { createPlan, deletePlan, loadPlan, savePlan } from "../../src/store/plan.js";
import type { CompletionRequest, CompletionResult } from "../../src/types.js";
import { declaredAnswer } from "../helpers/declared-answer.js";

const streamMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/llm/router.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/llm/router.js")>(),
  streamWithProvider: (request: CompletionRequest, onToken: (text: string) => void) => streamMock(request, onToken),
}));

const dirs: string[] = [];

afterEach(async () => {
  streamMock.mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function runWithDraft(sessionId: string, mode: "agent" | "plan") {
  await savePlan(createPlan({ sessionId, goal: "An older idea", detail: "Drafted in plan mode.", kind: "coding", taskTitles: ["Old task"] }));
  const dir = mkdtempSync(join(tmpdir(), "clai-stale-draft-"));
  dirs.push(dir);
  const target = join(dir, "note.txt");
  const requests: CompletionRequest[] = [];
  streamMock.mockImplementation(async (request: CompletionRequest, onToken: (text: string) => void): Promise<CompletionResult> => {
    requests.push({ ...request, messages: request.messages.map((message) => ({ ...message })) });
    if (requests.length > 1) return declaredAnswer(request, "Wrote the note.", onToken);
    const toolCalls = [{ id: "call-1", name: "fs_write", args: { path: target, content: "hello\n" } }];
    return { provider: "openai", model: "gpt-4o-mini", text: "", toolCalls, finishReason: "tool_calls" };
  });
  const notices: string[] = [];
  const onEvent = (event: AgentEvent) => { if (event.type === "notice") notices.push(event.text); };
  try {
    await runAgentTurn(`write ${target}`, {
      provider: "openai", model: "gpt-4o-mini", maxSteps: 3, displayPrompt: null, autoConfirm: true,
      session: createSessionPolicy(sessionId), mode, onEvent,
    });
    return { requests, notices, target, status: (await loadPlan(sessionId))?.status };
  } finally {
    await deletePlan(sessionId);
  }
}

describe("an unaccepted plan draft in agent mode", () => {
  it("is marked abandoned so the new agent-mode request runs", async () => {
    const { requests, notices, target, status } = await runWithDraft("stale-draft-agent", "agent");
    expect(status).toBe("abandoned");
    expect(notices.join("\n")).toContain("the draft is marked abandoned");
    expect(requests.map((request) => JSON.stringify(request.messages)).join("\n")).not.toContain("plan awaiting approval");
    expect(readFileSync(target, "utf8")).toBe("hello\n");
  });

  it("stays a draft in plan mode", async () => {
    const { status, notices } = await runWithDraft("stale-draft-plan", "plan");
    expect(status).toBe("draft");
    expect(notices.join("\n")).not.toContain("marked abandoned");
  });
});
