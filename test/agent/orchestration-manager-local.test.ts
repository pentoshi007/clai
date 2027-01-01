import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionPolicy, runAgent } from "../../src/modes/agent.js";
import { getConfig, updateConfig } from "../../src/store/config.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import type { CompletionRequest, CompletionResult, NativeToolCall } from "../../src/types.js";

const stream = vi.hoisted(() => vi.fn<(request: CompletionRequest) => Promise<CompletionResult>>());
vi.mock("../../src/llm/router.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/llm/router.js")>(), streamWithProvider: stream,
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => undefined }));

const route = { provider: "openai" as const, model: "gpt-4o-mini" };
const initial = "Archive: https://service.example.test/status";
let root: string;
let path: string;
let manager: SubagentManager;
let permissions: ReturnType<typeof getConfig>["permissions"];

beforeEach(async () => {
  permissions = getConfig().permissions;
  updateConfig({ permissions: "default" });
  root = await mkdtemp(join(tmpdir(), "clai-local-followup-"));
  path = join(root, "report.md");
  await writeFile(path, initial);
  manager = new SubagentManager(crypto.randomUUID(), { identity: () => "hacker" });
  manager.setEnabled(true);
  manager.reconcileHackerCapacity(true);
});

afterEach(async () => {
  stream.mockReset();
  manager.dispose();
  updateConfig({ permissions });
  await rm(root, { recursive: true, force: true });
});

async function followUp(calls: NativeToolCall[], approve: () => boolean) {
  const session = createSessionPolicy(manager.parentSessionId, "hacker", true);
  session.subagents = manager;
  const completed: string[] = [];
  const confirmTool = vi.fn(async () => approve());
  for (const call of calls) stream.mockResolvedValueOnce({ ...route, text: "", finishReason: "tool_calls", toolCalls: [call] });
  stream.mockResolvedValue({ ...route, finishReason: "tool_calls", text: "Local review complete.", toolCalls: [
    { id: "finish", name: "turn.end", args: { reason: "4", summary: "Local review complete." } },
  ] });
  await runAgent("Update only the label on the existing local report, no new testing.", {
    session, ...route, mode: "agent", maxSteps: 6, onEvent: () => undefined,
    confirm: { confirmTool, confirmPentest: async () => false },
    onToolResult: (call, result) => { if (result.ok) completed.push(call.name); },
  });
  return { completed, confirmTool };
}

function edit(): NativeToolCall {
  return { id: "edit", name: "fs.edit", args: { path, oldText: "Archive:", newText: "Source:" } };
}

describe("manager local follow-ups through the turn loop", () => {
  it("reads and edits local evidence with no child or phase restart", async () => {
    const result = await followUp([{ id: "read", name: "fs.read", args: { path } }, edit()], () => true);
    expect(result.completed).toEqual(["fs.read", "fs.edit"]);
    expect(await readFile(path, "utf8")).toBe(initial.replace("Archive:", "Source:"));
    expect(manager.list()).toEqual([]);
    expect(manager.orchestrationState()).toBeUndefined();
    expect(stream).toHaveBeenCalledTimes(3);
  });

  it("rechecks ownership if a child takes the file during confirmation", async () => {
    const result = await followUp([edit()], () => {
      vi.spyOn(manager, "ownerOf").mockReturnValue({
        ...route, id: "writer", title: "Edit", mode: "implement", scope: [path], cwd: root, prompt: "Update report",
        parentSessionId: manager.parentSessionId, attempt: 1, status: "running", createdAt: 1, updatedAt: 1, events: [],
      });
      return true;
    });
    expect(result.confirmTool).toHaveBeenCalled();
    expect(result.completed).toEqual([]);
    expect(await readFile(path, "utf8")).toBe(initial);
  });

  it("respects a refused outside-folder edit", async () => {
    const result = await followUp([edit()], () => false);
    expect(result.confirmTool).toHaveBeenCalled();
    expect(result.completed).toEqual([]);
    expect(await readFile(path, "utf8")).toBe(initial);
  });
});
