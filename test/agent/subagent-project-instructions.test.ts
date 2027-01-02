import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionRequest, CompletionResult } from "../../src/types.js";
import type { SubagentCheckpoint, SubagentRun, SubagentWorkerInput } from "../../src/agent/subagents/types.js";

vi.mock("../../src/llm/router.js", () => ({ streamWithProvider: vi.fn() }));
vi.mock("../../src/tools/registry.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../../src/tools/registry.js")>(), runToolCall: vi.fn() }));
vi.mock("../../src/llm/capability/tool-dialect.js", () => ({ resolveToolDialect: vi.fn(() => "openai") }));

import { streamWithProvider } from "../../src/llm/router.js";
import { runToolCall } from "../../src/tools/registry.js";
import { resolveToolDialect } from "../../src/llm/capability/tool-dialect.js";
import { runSubagent } from "../../src/agent/subagents/worker.js";
import { FENCED_PROTOCOL } from "../../src/agent/subagents/worker-profile.js";
import { invalidateInstructionCache, loadAgentInstructions } from "../../src/instructions/load.js";
import { SUBAGENT_INDEX_PREFIX } from "../../src/agent/durable-blocks.js";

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
      ...workerInput({ attempt, role: "hacker_tester", targetDir: project }),
      checkpoint, contextLimitTokens: () => limit,
    });
    await resume(1, 65_536);
    await writeRules(project, "Changed while paused.");
    await resume(2, 65_536);
    await resume(3, 128_000);
    expect(requests).toHaveLength(3);
    expect(systemOf(0)).toContain(CLAI_RULE);
    expect(systemOf(1)).toBe(systemOf(0));
    expect(assignmentOf(1)).toBe(assignmentOf(0));
    expect(requests[1]!.tools).toEqual(requests[0]!.tools);
    expect(systemOf(2).length).toBeGreaterThan(systemOf(0).length);
  });
});

describe("subagent route and tool protocol", () => {
  it("keeps every native result adjacent to its call batch before attaching images", async () => {
    const images = [{ mediaType: "image/png", dataBase64: "abcd" }];
    vi.mocked(runToolCall).mockResolvedValueOnce({ ok: true, output: "Preview", images });
    reply({ ...readCall(), toolCalls: [
      { id: "image", name: "image.view", args: { path: "preview.png" } },
      { id: "file", name: "fs.read", args: { path: "src/example.ts" } },
    ] }, completion(REPORT));
    await runSubagent(workerInput());
    const { messages } = requests[1]!;
    expect(messages.slice(2).map(message => message.role)).toEqual(["assistant", "tool", "tool", "user"]);
    expect(messages.slice(3, 5).map(message => message.toolCallId)).toEqual(["image", "file"]);
    expect(messages.at(-1)?.images).toEqual(images);
    expect(checkpoint?.messages.slice(0, messages.length)).toEqual(messages);
  });
  it.each(["research", "implement"] as const)("only advertises supported image tools to text-only %s workers", async mode => {
    const run = workerInput({ mode, model: "gpt-3.5-turbo", scope: ["src"] });
    reply(completion(mode === "research" ? REPORT : "Status: partial\n## Summary\nInspected files.\n## Changes\nNo changes.\n## Verification\nNot run.\n## Handoff\nCheck the image."));
    await runSubagent({ ...run, workspace: { cwd: project, source: project, checkout: project, isolation: "shared" } });
    const tools = requests[0]!.tools!.map(tool => tool.name);
    expect(tools).toContain("image.ocr");
    expect(tools).not.toContain("image.view");
  });

  it.each(["shared", "worktree"] as const)("shows the static implementation shell.exec description to a %s child", async isolation => {
    reply(completion("Status: partial\n## Summary\nInspected files.\n## Changes\nNo changes.\n## Verification\nNot run.\n## Handoff\nRun checks."));
    const workspace = { isolation, cwd: project, source: project, checkout: project };
    await runSubagent({ ...workerInput({ mode: "implement", scope: ["src"] }), workspace });
    const shell = requests[0]!.tools!.find(tool => tool.name === "shell.exec")!;
    expect(shell.description).toContain("build, test");
    expect(shell.description).not.toMatch(/inspection only/i);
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
});

describe("subagent instruction placement", () => {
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
    await writeRules(target, TARGET_RULE, "Keep the original notes.");
    reply(completion(HACKER_REPORT));
    await runSubagent(workerInput({ role: "hacker_tester", targetDir: project }));
    await runSubagent(workerInput({ id: "child-2", role: "hacker_tester", targetDir: target }));
    expect(systemOf(0)).toContain(CLAI_RULE);
    expect(assignmentOf(0)).not.toContain("AGENT INSTRUCTIONS");
    expect(assignmentOf(0)).not.toContain(CLAI_RULE);
    expect(systemOf(1)).toContain(CLAI_RULE);
    expect(assignmentOf(1)).toContain(`AGENT INSTRUCTIONS\n# CLAI.md\n\n- ${TARGET_RULE}`);
    expect(assignmentOf(1)).toContain("Keep the original notes.");
  });
});

async function writeIndex(title: string): Promise<void> {
  const dir = join(project, ".clai-orchestration");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "agents.jsonl"), JSON.stringify({ id: "other", title }) + "\n");
}

describe("subagent index isolation", () => {
  it("does not expose sibling titles to clean-room workers", async () => {
    await writeIndex("Confidential sibling title");
    reply(completion(HACKER_REPORT));
    await runSubagent(workerInput({ role: "hacker_reviewer", targetDir: project, cleanRoom: true }));
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("Confidential sibling title");
  });

  it("does not follow an external instructions directory in a separate target", async () => {
    const target = join(temporary, "target");
    await mkdir(target);
    await writeRules(join(temporary, "outside"), "External private rule");
    await symlink(join(temporary, "outside", ".clai"), join(target, ".clai"), process.platform === "win32" ? "junction" : "dir");
    reply(completion(HACKER_REPORT));
    await runSubagent(workerInput({ role: "hacker_reviewer", targetDir: target }));
    expect(assignmentOf(0)).not.toContain("External private rule");
  });

  it("appends missing standing context to resumed workers without rewriting saved messages", async () => {
    reply(completion(REPORT));
    await runSubagent(workerInput());
    const prefix = checkpoint!.messages;
    await writeIndex("New sibling");
    await writeRules(project, CLAI_RULE, RECORDED_RULE);
    await runSubagent({ ...workerInput({ attempt: 2 }), checkpoint, followup: { prompt: "Confirm the export." } });
    const resumed = requests[1]!.messages;
    expect(resumed.slice(0, prefix.length)).toEqual(prefix);
    expect(JSON.stringify(resumed)).not.toContain("New sibling");
    expect(JSON.stringify(resumed)).toContain(CLAI_RULE);
    expect(JSON.stringify(resumed)).toContain(RECORDED_RULE);
  });

  it("never sends the parent's subagent registry to workers and keeps the fenced schema prefix fixed", async () => {
    vi.mocked(resolveToolDialect).mockReturnValue("none");
    reply(completion(REPORT));
    await writeIndex("First sibling");
    await runSubagent(workerInput());
    await writeIndex("Later sibling");
    await runSubagent(workerInput());
    expect(systemOf(0) === systemOf(1)).toBe(true);
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("First sibling");
    expect(JSON.stringify(requests[1]!.messages)).not.toContain("Later sibling");
  });

  it("drops a registry block saved by an older worker when it resumes", async () => {
    reply(completion(REPORT));
    await runSubagent(workerInput());
    const legacy = { role: "system" as const, content: `${SUBAGENT_INDEX_PREFIX}\n- [old] Legacy sibling` };
    const saved = { ...checkpoint!, messages: [...checkpoint!.messages, legacy] };
    await runSubagent({ ...workerInput({ attempt: 2 }), checkpoint: saved, followup: { prompt: "Confirm the export." } });
    expect(JSON.stringify(requests[1]!.messages)).not.toContain("Legacy sibling");
  });
});
