import { describe, expect, it } from "vitest";
import type { ToolCall, ToolResult } from "../../src/types.js";
import { groupToolCallsForExecution } from "../../src/agent/tool-call-parser.js";
import { bindToolCalls } from "../../src/agent/turn/loop/call-binding.js";
import { canShareBatch } from "../../src/agent/turn/loop/call-scheduling.js";
import { executeToolGroups, type GroupExecutionPorts } from "../../src/agent/turn/loop/group-execution.js";
import type { RecordedToolResult } from "../../src/agent/turn/loop/round-recorder.js";
import { createRoundState } from "../../src/agent/turn/loop/round-state.js";

const read = (after: number[] = []): ToolCall => ({ name: "fs.read", args: { path: "file", after } });
const command = (command: string, args: ToolCall["args"] = {}): ToolCall => ({
  name: "shell.exec", args: { command, after: [], ...args },
});
const bind = (calls: ToolCall[], visible = "") => bindToolCalls({
  nativeToolCalls: calls.map((call, index) => ({ id: String(index + 1), ...call })),
  visible, thinkContent: "", primaryCall: undefined,
});
const receipt = (call: ToolCall, result: Partial<ToolResult> = {}) => ({
  call, ok: result.ok ?? true, result: { ok: true, output: "receipt", ...result }, contextOutput: "receipt",
});

function batch(calls: ToolCall[] | string, limit = 8) {
  const bound = typeof calls === "string" ? bind([], calls) : bind(calls);
  const bindings = new Map(bound.map(entry => [entry.call, entry]));
  const groups = groupToolCallsForExecution([...bindings.keys()], call => canShareBatch(call, bindings.get(call)), limit);
  const started: string[] = [];
  const recorded = new Map<string, RecordedToolResult>();
  const remembered: string[] = [];
  const round = createRoundState(false, bound.length);
  const base: GroupExecutionPorts = {
    round, isCancelled: () => false, boundFor: call => bindings.get(call), eventIdFor: entry => entry.id,
    replay: () => undefined, execute: async call => receipt(call),
    record: (entry, result) => recorded.set(entry.id, result), remember: entry => remembered.push(entry.id),
  };
  const run = (ports: Partial<GroupExecutionPorts> = {}) => executeToolGroups({
    ...base, ...ports,
    execute: (call, id) => {
      started.push(id);
      return (ports.execute ?? base.execute)(call, id);
    },
  }, groups);
  return { run, round, recorded, remembered, started };
}

describe("same-response execution", () => {
  it("does not stall a ready branch behind a slower sibling, or a join behind the wrong receipt", async () => {
    const { run, recorded, started } = batch([read(), read(), read([1, 2]), read([2]), read([3, 4])]);
    const slow = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const done = run({ execute: async (call, id) => {
      if (id === "1") await slow.promise;
      if (id === "4") ready.resolve();
      return receipt(call);
    } });
    expect(started).toEqual(["1", "2"]);
    await ready.promise;
    expect(started).toEqual(["1", "2", "4"]);
    slow.resolve();
    await done;
    expect(started).toEqual(["1", "2", "4", "3", "5"]);
    expect([...recorded.keys()]).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("carries success and failure across bounded groups without consuming skips as work", async () => {
    const { run, recorded, remembered, started } = batch([read(), read(), read([1]), read([2]), read([3])], 2);
    await run({ execute: async (call, id) => receipt(call, { ok: id !== "1" }) });
    expect(started).toEqual(["1", "2", "4"]);
    expect(remembered).toEqual(started);
    expect([...recorded.values()].map(r => r.skipped ?? false)).toEqual([false, false, true, false, true]);
  });

  it("replays only a ready call, never a skipped one", async () => {
    const { run, recorded, remembered, started } = batch([read(), read([1]), read([2])]);
    const replayed: string[] = [];
    await run({
      replay: ({ call, id }) => {
        replayed.push(id);
        if (id === "1") return { ...receipt(call), suppressedRepeat: true };
      },
      execute: async call => receipt(call, { ok: false }),
    });
    expect(replayed).toEqual(["1", "2"]);
    expect(started).toEqual(["2"]);
    expect(remembered).toEqual(started);
    expect(recorded.get("3")?.skipped).toBe(true);
  });

  it("settles siblings and skips dependents before propagating an infrastructure error", async () => {
    const { run, recorded, started } = batch([read(), read([1]), read()]);
    await expect(run({ execute: async (call, id) => {
      if (id === "1") throw new Error("transport failed");
      return receipt(call);
    } })).rejects.toThrow("transport failed");
    expect(started).toEqual(["1", "3"]);
    expect(recorded.get("2")?.skipped).toBe(true);
    expect(recorded.get("3")?.ok).toBe(true);
  });
});

describe("completion and cancellation boundaries", () => {
  const job = { id: "job", artifactPath: "path", status: "running" };
  it.each([
    ["partial", { partial: true }], ["failed launch", { runFailure: true }], ["nonzero shell exit", { exitCode: 1 }],
    ["running job", { backgroundJob: job }], ["failed job", { backgroundJob: { ...job, status: "exited", exitCode: 2 } }],
  ] as const)("does not release a dependent after a %s", async (_, result) => {
    const { run, started, recorded } = batch([command("node --version"), read([1]), read()]);
    await run({ execute: async (call, id) => receipt(call, id === "1" ? result : {}) });
    expect(started).toEqual(["1", "3"]);
    expect(recorded.get("2")?.skipped).toBe(true);
  });

  it.each(["terminal.start", "subagent.start"])("does not confuse %s with a completed task", async name => {
    const { run, started } = batch([{ name, args: {} }, read([1]), read()]);
    await run();
    expect(started).toEqual(["1", "3"]);
  });

  it("skips a denied branch without cancelling unrelated work", async () => {
    const { run, started } = batch([read(), read([1]), read()]);
    await run({ execute: async (call, id) => ({ ...receipt(call), blockOrCancel: id === "1" }) });
    expect(started).toEqual(["1", "3"]);
  });

  it("stops queued calls and later groups after abort even if their own prerequisite succeeded", async () => {
    const { run, started, round } = batch([read(), read(), read([2]), command("node --version")], 3);
    await run({ execute: async (call, id) => ({ ...receipt(call), aborted: id === "1" }) });
    expect(started).toEqual(["1", "2"]);
    expect(round.aborted).toBe(true);
  });

  it("does not dispatch a waiting call when the outer turn is cancelled during a successful parent", async () => {
    const { run, started, round } = batch([read(), read([1]), read()], 2);
    const abort = new AbortController();
    await run({ isCancelled: () => abort.signal.aborted, execute: async call => { abort.abort(); return receipt(call); } });
    expect(started).toEqual(["1"]);
    expect(round.aborted).toBe(true);
  });

  it.each([true, false])("respects the approval or failure barrier on plan creation (ok=%s)", async ok => {
    const { run, started, round } = batch([{ name: "plan.create", args: {} }, read()]);
    await run({ execute: async call => receipt(call, { ok }), record: () => { round.awaitingPlanApproval = ok; } });
    expect(started).toEqual(["1"]);
  });
});

describe("batch admission", () => {
  it.each([
    [command("node --version"), true], [command('node -e "console.log(123)"'), true],
    [{ name: "shell.exec", args: { command: "pwd" } }, true], [command("node --version &"), false],
    [command("node --version > out"), false], [command("node $FILE"), false], [command("sudo node --version"), false],
    [command("node '"), false], [command(""), false], [command("pwd", { background: "always" }), false],
    [command("node --version", { responder: true }), false], [{ name: "fs.write", args: { after: [] } }, false],
    [{ name: "http.fetch", args: { method: "POST", after: [] } }, false],
    [{ name: "http.fetch", args: { method: "head" } }, true],
  ] as const)("checks eligibility of %j", (call, expected) => {
    const entry = bind([call])[0]!;
    expect(canShareBatch(entry.call, entry)).toBe(expected);
  });

  it("does not consume an unrelated tool's after argument", () => {
    const [bound] = bind([{ name: "custom.page", args: { after: "cursor" } }]);
    expect(bound?.call.args).toEqual({ after: "cursor" });
    expect(bound?.prerequisites).toBeUndefined();
  });

  it("does not remap a dependency to a different call when a text fence drops out", () => {
    const text = ["invalid", JSON.stringify(read()), JSON.stringify(command("node --version", { after: [1] }))]
      .map(body => `\`\`\`tool\n${body}\n\`\`\``).join("\n");
    const bound = bind([], text);
    expect(bound).toHaveLength(2);
    expect(bound[1]?.prerequisites).toBe("invalid");
  });
});

describe("original positions in text scheduling", () => {
  const first = command("node --version");
  const next = command("node -p 1");
  const dropped = command("node -p 2", { after: [2] });
  const valid = command("node -p 3", { after: [1, 3] });
  it.each(["fence", "inline", "xml"])("never renumbers a removed %s call or rejects unrelated inputs", async format => {
    const text = [first, first, next, dropped, valid].map(call => {
      const value = JSON.stringify(call);
      if (format === "xml") return `<tool_call>${value}</tool_call>`;
      return "```tool" + (format === "inline" ? "" : "\n") + value + "\n```";
    }).join("\n");
    const { run, recorded } = batch(text);
    await run();
    expect([...recorded.values()].map(r => [r.call.args.command, r.ok])).toEqual([
      ["node --version", true], ["node -p 1", true], ["node -p 2", false], ["node -p 3", true],
    ]);
  });

  it("retains original numbering when the parser caps repeated calls of one type", async () => {
    const calls = Array.from({ length: 6 }, (_, i) => command(`node -p ${i}`));
    const text = [...calls, read([6]), read([5])].map(c => `\`\`\`tool\n${JSON.stringify(c)}\n\`\`\``).join("\n");
    const { run, recorded } = batch(text);
    await run();
    expect([...recorded.values()].map(r => r.ok)).toEqual([true, true, true, true, true, false, true]);
  });
});
