import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAgentTurn } from "../../src/agent/runner.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { hasOrphanToolMessages } from "../../src/agent/tool-history.js";
import { executeAutomaticCompaction } from "../../src/agent/turn/automatic-compaction-execution.js";
import { liveSkillFiles } from "../../src/agent/context/compaction-skills.js";
import { getSkillIndex, invalidateSkillIndex } from "../../src/skills/registry.js";
import { executeReadOnlyCall, formatWorkerOutput, prepareReadOnlyCall } from "../../src/agent/subagents/read-only-tools.js";
import { runToolCall } from "../../src/tools/registry.js";
import { formatToolContext } from "../../src/agent/tool-output-formatting.js";
import type { ChatMessage, CompletionRequest, ToolCall } from "../../src/types.js";
import { wirePrefix, type Prefix, type Route } from "./wire-prefix.js";

const stream = vi.hoisted(() => vi.fn());
vi.mock("../../src/llm/router.js", async original => ({
  ...await original<typeof import("../../src/llm/router.js")>(), streamWithProvider: stream,
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => undefined }));

const skill = "fixture-typesetting";
const body = "CORE_START\n" + "spacing\n".repeat(1200) + "CORE_MIDDLE\n" + "sizing\n".repeat(1300) + "CORE_END";
const tables = "TABLES_START\n" + "row definition and spacing\n".repeat(1400) + "TABLES_END";
const fonts = "FONTS_START\n" + "font selection and weights\n".repeat(1400) + "FONTS_END";
const load = { name: "skill.load", args: { name: skill } };
const finish = { name: "turn.end", args: { reason: "answered", answer: "The document layout is ready." } };
let root: string;
let dir: string;
let work: ToolCall;
let references: ToolCall;

beforeEach(async () => {
  stream.mockReset();
  root = await mkdtemp(join(tmpdir(), "skill-delivery-"));
  dir = join(root, "skills", skill);
  vi.stubEnv("CLAI_SKILLS_PATH", join(root, "skills"));
  vi.stubEnv("CLAI_DATA_DIR", join(root, "data"));
  const refs = join(dir, "references");
  await mkdir(refs, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\nname: ${skill}\ndescription: Typeset the fixture.\n---\n\n${body}`);
  await writeFile(join(refs, "tables.md"), tables);
  await writeFile(join(refs, "fonts.md"), fonts);
  await writeFile(join(refs, "other.md"), "UNSELECTED_INSTRUCTIONS");
  await writeFile(join(root, "document.txt"), "DOCUMENT_CONTENT");
  work = { name: "fs.read", args: { path: join(root, "document.txt") } };
  references = { name: "fs.read", args: { files: ["tables.md", "fonts.md"].map(path => ({ path: join(refs, path) })) } };
  invalidateSkillIndex();
});

afterEach(async () => {
  invalidateSkillIndex();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function preservesPrefix(before: Prefix, after: Prefix) {
  expect(before.header === after.header).toBe(true);
  expect(after.timeline.length).toBeGreaterThan(before.timeline.length);
  expect(before.timeline.every((entry, index) => entry === after.timeline[index])).toBe(true);
}

async function recover(request: CompletionRequest, route: Route) {
  const source = structuredClone(request.messages);
  const summary = "## Active goal\nFormat the document.\n\n## Context gathered\nThe requested guides and document are available.\n\n## Current state and next steps\nApply the supplied layout and review the printed document.";
  const result = await executeAutomaticCompaction({
    messages: source, provider: request.provider!, model: request.model!, tools: request.tools,
    contextLimitTokens: 128_000, keepRecent: 2, forceDirectSinglePass: true, durableEnvelope: undefined,
    summarize: async () => summary,
  });
  expect(result.summarized).toBe(true);
  expect(source).toEqual(request.messages);
  expect(hasOrphanToolMessages(result.messages)).toBe(false);
  expect(liveSkillFiles(result.messages)).toEqual(new Set([join(dir, "SKILL.md")]));
  const compacted = { ...request, messages: result.messages };
  const before = wirePrefix(compacted, route);
  expect(before.header === wirePrefix(request, route).header).toBe(true);
  const next: ChatMessage = { role: "assistant", content: "Ready for the next layout step." };
  preservesPrefix(before, wirePrefix({ ...compacted, messages: [...result.messages, next] }, route));
  for (const part of [body, tables, fonts]) {
    expect(result.messages.filter(msg => msg.content.includes(part))).toHaveLength(1);
  }
  const wire = before.timeline.join("\n");
  expect(wire.indexOf("CORE_START")).toBeGreaterThanOrEqual(0);
  expect(wire.indexOf("CORE_START")).toBeLessThan(wire.indexOf("TABLES_START"));
  expect(wire.includes("FONTS_END")).toBe(true);
}

it.each([
  ["openai", "gpt-4o-mini", "chat"],
  ["openai", "gpt-5.4-mini", "responses"],
  ["anthropic", "claude-sonnet-4-5", "anthropic"],
  ["gemini", "gemini-2.5-pro", "gemini"],
] as const)("preserves %s/%s %s prefixes through core, large references, work and recovery", async (provider, model, route) => {
  const requests: CompletionRequest[] = [];
  const rounds = [[work, load, references], [work, references], [work], [finish]];
  const started: ToolCall[] = [];
  stream.mockImplementation(async (request: CompletionRequest) => {
    const round = requests.length;
    requests.push({ ...request, messages: structuredClone(request.messages) });
    const toolCalls = (rounds[round] ?? [finish]).map((call, i) => ({ ...call, id: `round-${round}-${i}` }));
    return { provider, model, text: "", finishReason: "tool_calls", toolCalls };
  });
  await runAgentTurn("Read and format the supplied document.", {
    provider, model, session: createSessionPolicy(crypto.randomUUID()), autoConfirm: true,
    contextLimitTokens: 128_000, maxSteps: 10, toolCalling: "native", onToolStart: call => started.push(call),
  });
  expect(requests).toHaveLength(4);
  expect(started.filter(call => call.name !== "turn.end")).toEqual([load, references, work]);
  const wires = requests.map(request => wirePrefix(request, route));
  for (const [index, wire] of wires.entries()) {
    if (index) preservesPrefix(wires[index - 1]!, wire);
    const timeline = wire.timeline.join("\n");
    expect(wire.header.includes("CORE_START")).toBe(false);
    expect(timeline.includes("CORE_MIDDLE")).toBe(index > 0);
    expect(timeline.includes("TABLES_END")).toBe(index > 1);
    expect(timeline.includes("FONTS_END")).toBe(index > 1);
    expect(timeline.includes("DOCUMENT_CONTENT")).toBe(index > 2);
    expect(timeline.includes("UNSELECTED_INSTRUCTIONS")).toBe(false);
    expect(hasOrphanToolMessages(requests[index]!.messages)).toBe(false);
  }
  await recover(requests.at(-1)!, route);
});

it("blocks direct references without a live core even after an earlier receipt was summarized", async () => {
  const file = join(dir, "SKILL.md");
  const memory: ChatMessage = {
    role: "system", content: "Session memory from compacted earlier turns:\nThe layout skill was already loaded.",
    compaction: { recentUserPrompts: [], skills: [{ name: skill, file, resources: ["references/fonts.md"] }] },
  };
  const started: ToolCall[] = [];
  const messages: ChatMessage[][] = [];
  const steps = [references, load, work, references, work, finish];
  stream.mockImplementation(async (request: CompletionRequest) => {
    const index = messages.length;
    messages.push(structuredClone(request.messages));
    return { provider: "openai", model: "gpt-4o-mini", text: "", finishReason: "tool_calls", toolCalls: [{ ...steps[index] ?? finish, id: `call-${index}` }] };
  });
  await runAgentTurn("Continue the document layout.", {
    provider: "openai", model: "gpt-4o-mini", session: createSessionPolicy(crypto.randomUUID()), history: [memory],
    autoConfirm: true, contextLimitTokens: 128_000, maxSteps: 9, toolCalling: "native", onToolStart: call => started.push(call),
  });
  expect(messages[1]!.some(msg => msg.role === "tool" && msg.ok === false && msg.content.includes("Load the full core"))).toBe(true);
  expect(started.filter(call => call.name !== "turn.end")).toEqual([load, references, work]);
  expect(messages[3]!.some(msg => msg.content.includes("DOCUMENT_CONTENT"))).toBe(false);
  expect(messages[4]!.some(msg => msg.content.includes(fonts))).toBe(true);
  expect(messages[5]!.some(msg => msg.content.includes("DOCUMENT_CONTENT"))).toBe(true);
});

it("does not clip or lose the successful large siblings when one reference fails", async () => {
  const files = ["tables.md", "fonts.md", "missing.md"].map(path => ({ path: join(dir, "references", path) }));
  const calls = [load, { name: "fs.read", args: { files } }, work, finish];
  const requests: CompletionRequest[] = [];
  stream.mockImplementation(async (request: CompletionRequest) => {
    const index = requests.length;
    requests.push({ ...request, messages: structuredClone(request.messages) });
    const action = calls[index] ?? finish;
    return { provider: "openai", model: "gpt-4o-mini", text: "", finishReason: "tool_calls", toolCalls: [{ ...action, id: `mixed-${index}` }] };
  });
  await runAgentTurn("Typeset the document using the selected guidelines.", {
    provider: "openai", model: "gpt-4o-mini", session: createSessionPolicy(crypto.randomUUID()),
    autoConfirm: true, contextLimitTokens: 128_000, maxSteps: 9, toolCalling: "native",
  });
  const mixed = requests[2]!.messages.find(msg => msg.toolCallId === "mixed-1")!;
  expect(mixed.ok).toBe(false);
  expect(mixed.content.includes(tables)).toBe(true);
  expect(mixed.content.includes(fonts)).toBe(true);
  expect(mixed.content.includes("status=failed")).toBe(true);
  await recover(requests[3]!, "chat");
});

it("delivers long skill documents without line, worker, or generic output clipping", async () => {
  const long = "Start of layout\n" + "Typography rules.\n".repeat(4800) + "End of layout\n";
  const path = join(dir, "references", "typography.md");
  await writeFile(path, long);
  await getSkillIndex({ cwd: root });
  const call = { name: "fs.read", args: { path } };
  const result = await runToolCall(call, { confirmed: true });
  expect(result.ok).toBe(true);
  expect(formatToolContext(call, result) === long).toBe(true);
  const prepared = await prepareReadOnlyCall(root, call);
  const child = await executeReadOnlyCall(root, prepared, runToolCall, { confirmed: true });
  const expected = `Success: ${long}`;
  expect(formatWorkerOutput(call.name, child, expected.length).output === expected).toBe(true);
  const rejected = formatWorkerOutput(call.name, child, expected.length - 1);
  expect(rejected.ok).toBe(false);
  expect(rejected.output).not.toContain("Start of layout");
});

it("returns full worker batches, rejecting an over-budget file without showing a misleading excerpt", async () => {
  await getSkillIndex({ cwd: root });
  const prepared = await prepareReadOnlyCall(root, references);
  const result = await executeReadOnlyCall(root, prepared, runToolCall, { confirmed: true });
  const message = formatWorkerOutput(prepared.name, result, 120_000);
  expect(message.ok && message.output.includes(tables) && message.output.includes(fonts)).toBe(true);
  const path = join(dir, "references", "large.md");
  await writeFile(path, "UNDELIVERED_START\n" + "𠜎".repeat(50000));
  const read = { name: "fs.read", args: { files: [{ path }, { path: join(dir, "references", "fonts.md") }] } };
  const mixed = await runToolCall(read, { confirmed: true });
  expect(mixed.ok).toBe(false);
  expect(mixed.output.includes("UNDELIVERED_START")).toBe(false);
  expect(mixed.output.includes(fonts)).toBe(true);
  expect(mixed.output).toMatch(/retry.*alone/i);
  const single = await runToolCall({ name: "fs.read", args: { path } }, { confirmed: true });
  expect(single.ok && single.output.endsWith("𠜎".repeat(50000))).toBe(true);
});

it.each([true, false])("keeps the full skill when an ordinary read shares a batch (skill first: %s)", async skillFirst => {
  const path = join(dir, "SKILL.md");
  const instructions = `# Layout\n${"layout rules\n".repeat(5500)}Last instruction.\n`;
  await writeFile(path, instructions);
  const ordinary = join(root, "document.txt");
  const files = [{ path }, { path: ordinary }];
  if (!skillFirst) files.reverse();
  const call = { name: "fs.read", args: { files } };
  const prepared = await prepareReadOnlyCall(root, call);
  const result = await runToolCall(call, { confirmed: true });
  const worker = await executeReadOnlyCall(root, prepared, runToolCall, { confirmed: true });
  const formatted = formatWorkerOutput(call.name, worker, 100_000);
  for (const output of [formatToolContext(call, result), formatted.output]) {
    expect(output.includes(instructions)).toBe(true);
    expect(output.includes("DOCUMENT_CONTENT")).toBe(true);
    expect(output.indexOf(instructions) < output.indexOf("DOCUMENT_CONTENT")).toBe(skillFirst);
  }
  expect(formatted.ok).toBe(true);
  const tooSmall = formatWorkerOutput(call.name, worker, 12_000);
  expect(tooSmall.ok).toBe(false);
  expect(tooSmall.output.includes("layout rules")).toBe(false);

  const large = "ordinary evidence ".repeat(5000);
  await writeFile(ordinary, large);
  const mixed = await runToolCall(call, { confirmed: true });
  expect(mixed.output.includes(large)).toBe(true);
  const child = formatWorkerOutput(call.name, mixed, 100_000);
  expect(child.ok).toBe(true);
  for (const context of [formatToolContext(call, mixed), child.output]) {
    expect(context.includes(instructions)).toBe(true);
    expect(context.includes(large)).toBe(false);
    expect(context.includes("Output clipped")).toBe(true);
  }
});
