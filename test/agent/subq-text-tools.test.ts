import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { runAgentLoop } from "../../src/agent/runner.js";
import type { CompletionRequest, CompletionResult } from "../../src/types.js";

const stream = vi.hoisted(() => vi.fn<(request: CompletionRequest, token: (text: string) => void) => Promise<CompletionResult>>());
vi.mock("../../src/llm/router.js", async original => ({
  ...await original<typeof import("../../src/llm/router.js")>(), streamWithProvider: stream,
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => undefined }));
vi.mock("../../src/agent/confirm-port.js", async original => ({
  ...await original<typeof import("../../src/agent/confirm-port.js")>(),
  stdioConfirmPort: { confirmTool: async () => true },
}));

const route = { provider: "subq", model: "subq-savant-1.5" } as const;
const done = { ...route, text: "<turn_end>Finished.</turn_end>", finishReason: "stop" };

async function runFixture(responses: CompletionResult[]) {
  const sent: CompletionRequest["messages"][] = [];
  const displayed: string[] = [];
  stream.mockImplementation(async (request, token) => {
    sent.push(structuredClone(request.messages));
    const result = responses.shift() ?? done;
    for (const chunk of result.text.match(/[^]{1,7}/g) ?? []) token(chunk);
    return result;
  });
  const answer = await runAgentLoop("Run the local example and summarize its output.", {
    ...route, maxSteps: 5,
    onEvent(event) {
      if (event.type === "assistant-message" && event.text) displayed.push(event.text);
    },
  });
  expect(answer).toBe("Finished.");
  expect(displayed.join(" ")).not.toMatch(/\[Tool|call_|<turn|command|\.cjs/);
  return { sent, displayed };
}

it("dispatches both SubQ text calls through the real shell and continues with both results", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "clai-subq-text-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "example.cjs"), `
    require('node:fs').appendFileSync('runs', process.argv[2]);
    console.log('fixture-' + process.argv[2]);
  `);
  const command = `"${process.execPath}" example.cjs`;
  const text = [
    "Checking the example.",
    `[Tool calls: shell.exec · call_abc]\n${JSON.stringify({ command: `${command} a`, cwd })}`,
    `[Tool calls: shell.exec · call_def]\n${JSON.stringify({ command: `${command} b`, cwd, after: [1] })}`,
  ].join("\n\n");
  const replay = text.slice(text.indexOf("[Tool"));
  const { sent, displayed } = await runFixture([{ ...route, text, finishReason: "stop" }, { ...route, text: replay }]);
  expect(displayed).toEqual(["Checking the example.", "Finished."]);
  expect(sent).toHaveLength(3);
  expect(sent[2]!.filter(message => message.role === "tool")).toMatchObject([
    { ok: true, toolCallId: "call_abc", content: expect.stringContaining("fixture-a") },
    { ok: true, toolCallId: "call_def", content: expect.stringContaining("fixture-b") },
  ]);
  expect(sent[2]!.at(-1)?.content).toContain("previously issued call IDs");
  expect(await readFile(join(cwd, "runs"), "utf8")).toBe("ab");
});

it("prefers native calls and rejects replayed IDs or a truncated second call without dispatching the first", async () => {
  const echo = '[Tool calls: shell.exec · call_previous]\n{"command":"echo ignored"}';
  const { sent } = await runFixture([
    { ...route, text: `Checking.\n${echo}`, toolCalls: [{ id: "call_previous", name: "fs.read", args: { path: "package.json", limit: 1 } }] },
    { ...route, text: echo },
    { ...route, text: `${echo.replace("previous", "new")}\n[Tool calls: fs.read · call_b]\n{"path":` },
  ]);
  expect(sent).toHaveLength(4);
  const history = sent.at(-1)!;
  expect(history.filter(message => message.role === "tool")).toMatchObject([{ ok: true, toolCallId: "call_previous" }]);
  expect(history.filter(message => message.role === "user" && message.content.includes("NOTHING ran"))).toHaveLength(2);
  expect(history.filter(message => message.role === "assistant").map(message => message.content).join(" ")).not.toContain("echo ignored");
});

it("closes a follow-up with a paired turn.end exactly once through the regular validation path", async () => {
  const messages: string[] = [];
  const calls: string[] = [];
  stream.mockReset();
  stream.mockResolvedValue({ ...route, text: 'Here is the answer.\n<turn_end>{"reason":"4","summary":"Answered."}</turn_end>' });
  const answer = await runAgentLoop("Can you summarize the previous answer?", {
    ...route, identity: "hacker", mode: "agent", maxSteps: 3,
    onEvent(event) {
      if (event.type === "tool-call") calls.push(event.name);
      if (event.type === "assistant-message" && event.text) messages.push(event.text);
    },
  });
  expect(calls).toEqual(["turn.end"]);
  expect(answer).toBe("Here is the answer.");
  expect(messages).toEqual([answer]);
  expect(stream).toHaveBeenCalledTimes(1);
});
