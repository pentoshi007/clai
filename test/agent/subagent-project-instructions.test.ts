import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionRequest, CompletionResult } from "../../src/types.js";
import type { SubagentCheckpoint, SubagentRun, SubagentWorkerInput } from "../../src/agent/subagents/types.js";

vi.mock("../../src/llm/router.js", () => ({ streamWithProvider: vi.fn() }));
vi.mock("../../src/tools/registry.js", () => ({ runToolCall: vi.fn() }));
vi.mock("../../src/llm/capability/tool-dialect.js", () => ({ resolveToolDialect: vi.fn(() => "openai") }));

import { streamWithProvider } from "../../src/llm/router.js";
import { runToolCall } from "../../src/tools/registry.js";
import { resolveToolDialect } from "../../src/llm/capability/tool-dialect.js";
import { runSubagent } from "../../src/agent/subagents/worker.js";
import { FENCED_PROTOCOL } from "../../src/agent/subagents/worker-profile.js";
import { invalidateInstructionCache, loadAgentInstructions } from "../../src/instructions/load.js";

const CLAI_RULE = "Keep every function under sixty lines.";
const RECORDED_RULE = "Do not add comments in code.";
const TARGET_RULE = "Label every request with the engagement id.";

const REPORT = `Status: complete
## Findings
Verified: src/example.ts exports the answer constant.
## Evidence
src/example.ts:1 exports answer = 42.
## Next steps
None.
## Coverage gaps
None.`;

const HACKER_REPORT = [
  "Status: complete", "## Summary", "Finished testing.", "## Findings", "No findings",
  "## Coverage", "All assigned surfaces tested", "## Files", "shard notes", "## Debrief",
  "FALSIFIED_CLAIMS:", "OBSERVED_DELTAS:", "ADJACENT_PIVOTS:", "SPINOFF_SURFACES:", "CREATED_FILES:",
].join("\n");

const completion = (text: string): CompletionResult => ({ provider: "openai", model: "gpt-4.1", text, finishReason: "stop" });
const readCall = (): CompletionResult => ({
  ...completion(""), finishReason: "tool_calls", toolCalls: [{ id: "read-1", name: "fs.read", args: { path: "src/example.ts" } }],
});

let temporary: string;
let project: string;
let requests: Pick<CompletionRequest, "messages" | "tools">[];
let checkpoint: SubagentCheckpoint | undefined;

async function writeRules(dir: string, claiRule: string, recordedRule?: string): Promise<void> {
  await mkdir(join(dir, ".clai"), { recursive: true });
  await writeFile(join(dir, ".clai", "CLAI.md"), `# CLAI.md\n\n- ${claiRule}\n`);
  if (recordedRule) await writeFile(join(dir, ".clai", "INSTRUCTIONS.md"), `# INSTRUCTIONS.md\n\n- ${recordedRule}\n`);
  invalidateInstructionCache();
}

function workerInput(overrides: Partial<SubagentRun> = {}): SubagentWorkerInput {
  const run: SubagentRun = {
    id: "child-1", parentSessionId: "parent", attempt: 1, title: "Inspect export",
    prompt: "Inspect the answer contract", context: "Research only", cwd: project,
    provider: "openai", model: "gpt-4.1", status: "running", createdAt: 1, updatedAt: 1, events: [], ...overrides,
  };
  return {
    run, signal: new AbortController().signal, emit: vi.fn(),
    saveCheckpoint: (value) => { checkpoint = structuredClone(value); },
  };
}

function reply(...replies: CompletionResult[]): void {
  vi.mocked(streamWithProvider).mockImplementation(async ({ messages, tools, model }) => {
    requests.push(structuredClone({ messages, tools }));
    const result = replies[Math.min(requests.length, replies.length) - 1]!;
    return { ...result, model: model ?? result.model };
  });
}

const systemOf = (index: number): string => requests[index]!.messages[0]!.content;
const assignmentOf = (index: number): string => requests[index]!.messages[1]!.content;

beforeEach(async () => {
  vi.resetAllMocks();
  vi.mocked(resolveToolDialect).mockReturnValue("openai");
  vi.mocked(runToolCall).mockResolvedValue({ ok: true, output: "src/example.ts:1: export const answer = 42;" });
  temporary = await mkdtemp(join(tmpdir(), "subagent-instructions-"));
  project = join(temporary, "project");
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src/example.ts"), "export const answer = 42;\n");
  requests = [];
  checkpoint = undefined;
});

afterEach(async () => {
  invalidateInstructionCache();
  await rm(temporary, { recursive: true, force: true });
});

describe("subagent project instructions", () => {
  it.each(["research", "implement"] as const)("sends the main agent's instruction block to %s subagents", async (mode) => {
    await writeRules(project, CLAI_RULE, RECORDED_RULE);
    const block = (await loadAgentInstructions({ cwd: project })).block!;
    const implementing = mode === "implement"
      ? { workspace: { cwd: project, source: project, isolation: "shared" as const }, authorize: async () => true }
      : {};
    reply(completion(REPORT.replace("## Findings", "## Summary\nNo changes.\n## Changes\nNo changes\n## Verification\nNot run.\n## Handoff\nNone\n## Findings")));
    await runSubagent({ ...workerInput({ mode, ...(mode === "implement" ? { scope: ["src"] } : {}) }), ...implementing });
    expect(block).toContain(CLAI_RULE);
    expect(block).toContain(RECORDED_RULE);
    expect(systemOf(0)).toContain(block);
    expect(() => JSON.parse(assignmentOf(0))).not.toThrow();
  });

  it("keeps the request prefix byte-identical across rounds and resumes while the files change", async () => {
    await writeRules(project, CLAI_RULE);
    reply(readCall(), completion(REPORT));
    vi.mocked(runToolCall).mockImplementation(async () => {
      await writeRules(project, "Changed while running.");
      return { ok: true, output: "src/example.ts:1: export const answer = 42;" };
    });
    await runSubagent(workerInput());
    await runSubagent({ ...workerInput({ attempt: 2 }), checkpoint, followup: { prompt: "Confirm the export." } });
    expect(requests).toHaveLength(3);
    expect(systemOf(0)).toContain(CLAI_RULE);
    for (const request of requests.slice(1)) {
      expect(request.messages.slice(0, 2)).toEqual(requests[0]!.messages.slice(0, 2));
      expect(request.tools).toEqual(requests[0]!.tools);
    }
    expect(requests[2]!.messages.slice(0, requests[1]!.messages.length)).toEqual(requests[1]!.messages);
  });

  it("retains the compact system prefix on resume and expands it only when the route budget grows", async () => {
    await writeRules(project, CLAI_RULE);
    reply(completion(HACKER_REPORT));
    const resume = (attempt: number, limit: number) => runSubagent({
      ...workerInput({ attempt, role: "hacker_reviewer", targetDir: project }),
      checkpoint, contextLimitTokens: () => limit,
    });
    await resume(1, 65_536);
    const second = requests.length;
    await writeRules(project, "Changed while paused.");
    await resume(2, 65_536);
    const third = requests.length;
    await resume(3, 128_000);
    expect(systemOf(0)).toContain(CLAI_RULE);
    expect(systemOf(second) === systemOf(0)).toBe(true);
    expect(assignmentOf(second)).toBe(assignmentOf(0));
    expect(requests[second]!.tools).toEqual(requests[0]!.tools);
    expect(systemOf(third).length).toBeGreaterThan(systemOf(0).length);
  });

  it.each(["research", "implement"] as const)("only advertises supported image tools to text-only %s workers", async mode => {
    const run = workerInput({ mode, model: "gpt-3.5-turbo", scope: ["src"] });
    reply(completion(mode === "research" ? REPORT : "Status: partial\n## Summary\nInspected files.\n## Changes\nNo changes.\n## Verification\nNot run.\n## Handoff\nCheck the image."));
    await runSubagent({ ...run, workspace: { cwd: project, source: project, checkout: project, isolation: "shared" } });
    const tools = requests[0]!.tools!.map(tool => tool.name);
    expect(tools).toContain("image.ocr");
    expect(tools).not.toContain("image.view");
  });

  it("updates the fenced tool catalog after a model change without changing the assignment", async () => {
    vi.mocked(resolveToolDialect).mockReturnValue("none");
    reply(completion(REPORT));
    await runSubagent(workerInput());
    const chosenRoute = { provider: "openai" as const, model: "gpt-3.5-turbo" };
    await runSubagent({ ...workerInput({ attempt: 2, chosenRoute }), checkpoint });
    expect(systemOf(0).includes("image.view")).toBe(true);
    expect(systemOf(1).includes("image.view")).toBe(false);
    expect(assignmentOf(1)).toBe(assignmentOf(0));
  });

  it("places the instructions before the fenced tool protocol", async () => {
    await writeRules(project, CLAI_RULE);
    vi.mocked(resolveToolDialect).mockReturnValue("none");
    reply(completion(REPORT));
    await runSubagent(workerInput());
    expect(systemOf(0).indexOf(CLAI_RULE)).toBeGreaterThan(-1);
    expect(systemOf(0).indexOf(CLAI_RULE)).toBeLessThan(systemOf(0).indexOf(FENCED_PROTOCOL));
  });

  it("leaves the system prompt untouched when no instruction file has content", async () => {
    reply(completion(REPORT));
    await runSubagent(workerInput());
    expect(systemOf(0)).not.toContain("PROJECT INSTRUCTIONS\n");
  });

  it("sends project instructions to hacker roles once and adds a separate target folder's own", async () => {
    const target = join(temporary, "target");
    await writeRules(project, CLAI_RULE, RECORDED_RULE);
    await writeRules(target, TARGET_RULE);
    reply(completion(HACKER_REPORT));
    await runSubagent(workerInput({ role: "hacker_tester", targetDir: project }));
    await runSubagent(workerInput({ id: "child-2", role: "hacker_tester", targetDir: target }));
    expect(systemOf(0)).toContain(CLAI_RULE);
    expect(assignmentOf(0)).not.toContain("AGENT INSTRUCTIONS");
    expect(assignmentOf(0)).not.toContain(CLAI_RULE);
    expect(systemOf(1)).toContain(CLAI_RULE);
    expect(assignmentOf(1)).toContain(`AGENT INSTRUCTIONS\n# CLAI.md\n\n- ${TARGET_RULE}`);
  });
});
