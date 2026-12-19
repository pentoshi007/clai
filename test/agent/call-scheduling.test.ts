import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCall, ToolResult } from "../../src/types.js";
import { groupToolCallsForExecution } from "../../src/agent/tool-call-parser.js";
import { bindToolCalls, reconcileToolCallIds } from "../../src/agent/turn/loop/call-binding.js";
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

beforeEach(() => {
  vi.spyOn(os, "availableParallelism").mockReturnValue(8);
  vi.spyOn(process, "availableMemory").mockReturnValue(4 * 1024 ** 3);
});

afterEach(() => { vi.restoreAllMocks(); });

describe("resource limits", () => {
  it.each([
    [16, 8192, 8], [3, 8192, 3], [8, 512, 2], [8, 64, 1], [8, 0, 1], [1, 8192, 1], [8, NaN, 1],
  ])("limits work on %i CPUs and %i MiB available without rejecting calls", async (cpus, mib, limit) => {
    vi.mocked(os.availableParallelism).mockReturnValue(cpus);
    vi.mocked(process.availableMemory).mockReturnValue(mib * 1024 ** 2);
    const calls = Array.from({ length: 37 }, () => read());
    const { run, recorded, started } = batch(calls);
    let active = 0;
    let peak = 0;
    await run({ execute: async call => {
      peak = Math.max(peak, ++active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      return receipt(call);
    } });
    expect(peak).toBe(limit);
    expect(process.availableMemory).toHaveBeenCalledTimes(1);
    expect(started).toEqual(calls.map((_, i) => String(i + 1)));
    expect([...recorded.keys()]).toEqual(started);
    expect([...recorded.values()].every(r => r.ok)).toBe(true);
  });

  it("falls back to serial execution when resource probes fail and does not probe barriers", async () => {
    vi.mocked(process.availableMemory).mockImplementation(() => { throw new Error("unavailable"); });
    const { run, started, recorded } = batch([read(), read(), { name: "task.update", args: {} }, read()]);
    const done = run();
    expect(started).toEqual(["1"]);
    await done;
    expect(process.availableMemory).toHaveBeenCalledTimes(1);
    expect([...recorded.keys()]).toEqual(["1", "2", "3", "4"]);
  });

  it.each([NaN, Infinity, 0, -1])("defaults an invalid slot limit of %s to serial progress", async limit => {
    const { run, started, recorded } = batch([read(), read(), read([1, 2])], limit);
    const done = run();
    expect(started).toEqual(["1"]);
    await done;
    expect([...recorded.keys()]).toEqual(["1", "2", "3"]);
  });
});

describe("ordered receipt buffering", () => {
  it("bounds pending receipts behind a straggler and drains in order across a large burst", async () => {
    const calls = Array.from({ length: 2048 }, () => read());
    calls.push(read([1, 2048]), read([2]), read([2050]));
    const { run, recorded, started, remembered } = batch(calls);
    const slow = Promise.withResolvers<void>();
    let prepared = 0;
    let maxPending = 0;
    const done = run({
      eventIdFor: bound => {
        maxPending = Math.max(maxPending, ++prepared - recorded.size);
        return bound.id;
      },
      execute: async (call, id) => {
        if (id === "1") await slow.promise;
        return receipt(call, { ok: id !== "2" });
      },
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    const beforeRelease = started.length;
    slow.resolve();
    await done;
    expect(beforeRelease).toBeGreaterThan(8);
    expect(maxPending).toBeLessThanOrEqual(32);
    expect(started).toEqual(calls.slice(0, 2049).map((_, i) => String(i + 1)));
    expect(remembered).toEqual(started);
    expect([...recorded.keys()]).toEqual(calls.map((_, i) => String(i + 1)));
    expect(recorded.get("2050")?.skipped).toBe(true);
    expect(recorded.get("2051")?.skipped).toBe(true);
  });

  it("drains active calls without dispatching more if recording fails", async () => {
    const { run, started, round } = batch(Array.from({ length: 20 }, () => read()), 2);
    const release = Promise.withResolvers<void>();
    let active = 0;
    const done = run({
      execute: async (call, id) => {
        active++;
        if (id !== "1") await release.promise;
        active--;
        return receipt(call);
      },
      record: () => { throw new Error("recorder failure"); },
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    const beforeRelease = [...started];
    release.resolve();
    await expect(done).rejects.toThrow("recorder failure");
    expect(active).toBe(0);
    expect(started).toEqual(beforeRelease);
    expect(round.aborted).toBe(true);
  });

});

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

  it("refills a released slot while another command runs, without crossing a write", async () => {
    const probe = command("node --version");
    const write = { name: "fs.write", args: { path: "out", content: "test" } };
    const { run, started, recorded } = batch([probe, probe, probe, probe, write, probe], 2);
    const slow = Promise.withResolvers<void>();
    const fast = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const done = run({ execute: async (call, id) => {
      peak = Math.max(peak, ++active);
      if (id === "1") await slow.promise;
      if (id === "2") await fast.promise;
      active--;
      return receipt(call, { ok: id !== "2" });
    } });
    expect(started).toEqual(["1", "2"]);
    fast.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    const beforeRelease = [...started];
    slow.resolve();
    await done;
    expect(beforeRelease).toEqual(["1", "2", "3", "4"]);
    expect(peak).toBe(2);
    expect(started).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect([...recorded.keys()]).toEqual(started);
    expect([...recorded.values()].map(result => result.ok)).toEqual([true, false, true, true, true, true]);
  });
});

describe("execution slots", () => {
  it("does not count dependency waits against the process limit", async () => {
    const { run, started, recorded } = batch([read(), read([1]), read([2]), read(), read([4])], 2);
    const slow = Promise.withResolvers<void>();
    const done = run({ execute: async (call, id) => {
      if (id === "1") await slow.promise;
      return receipt(call);
    } });
    await new Promise<void>(resolve => setImmediate(resolve));
    const beforeRelease = [...started];
    slow.resolve();
    await done;
    expect(beforeRelease).toEqual(["1", "4", "5"]);
    expect(started).toEqual(["1", "4", "5", "2", "3"]);
    expect([...recorded.keys()]).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("runs each command exactly once at capacity, in receipt order, across several refills", async () => {
    const calls = Array.from({ length: 29 }, (_, i) => command(`node -p ${i}`));
    const { run, started, recorded } = batch(calls);
    const active = new Set<string>();
    let peak = 0;
    await run({ execute: async (call, id) => {
      active.add(id);
      peak = Math.max(peak, active.size);
      await new Promise<void>(resolve => setImmediate(resolve));
      active.delete(id);
      return receipt(call);
    } });
    expect(peak).toBe(8);
    expect(started).toEqual(calls.map((_, i) => String(i + 1)));
    expect([...recorded.keys()]).toEqual(started);
    expect([...recorded.values()].every(r => r.ok && !r.skipped)).toBe(true);
  });

  it("releases a slot after a thrown error without starting its dependent", async () => {
    const { run, started, recorded } = batch([read(), read([1]), read(), read()], 1);
    await expect(run({ execute: async (call, id) => {
      if (id === "1") throw new Error("transport failed");
      return receipt(call);
    } })).rejects.toThrow("transport failed");
    expect(started).toEqual(["1", "3", "4"]);
    expect(recorded.get("2")?.skipped).toBe(true);
    expect(recorded.get("4")?.ok).toBe(true);
  });
});

describe("prerequisite outcomes", () => {
  it("carries success and failure across slot refills without consuming skips as work", async () => {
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

  it("stops preparing a large backlog on abort without starting any queued call", async () => {
    const { run, started, round } = batch(Array.from({ length: 1024 }, () => read()), 2);
    const eventIdFor = vi.fn<GroupExecutionPorts["eventIdFor"]>(bound => bound.id);
    await run({ eventIdFor, execute: async (call, id) => ({ ...receipt(call), aborted: id === "1" }) });
    expect(started).toEqual(["1", "2"]);
    expect(eventIdFor.mock.calls.length).toBeLessThanOrEqual(8);
    expect(round.aborted).toBe(true);
  });

  it("stops queued calls and later groups after abort even if their own prerequisite succeeded", async () => {
    const barrier = { name: "task.update", args: {} };
    const { run, started, round } = batch([read(), read(), read([2]), command("node --version"), barrier, read()], 2);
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
    [command("sleep 1 && echo done"), true], [command("git diff --stat"), true], [command("git status --short"), true],
    [command("python3 -c 'print(123)'"), true], [command("curl -sSI https://example.invalid"), true],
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

  it.each([
    "sort -o out input", "sort.exe /O out input", "find . -fprint out", "uniq in out", "tree -ao out",
    "rg --pre ./filter answer .", "cat in | sort --output=out", "git diff --output=out", "env sudo node -v",
    "Get-Content in | Set-Content out", "node -e 'require(\"fs\").writeFileSync(\"out\", \"value\")'",
    "node --eval='require(\"fs\").appendFileSync(\"out\",\"text\")'", "node local-script.js", "./custom --version",
    "node -p 'process.getBuiltinModule(\"fs\").appendFileSync(\"out\",\"ok\")'", "awk '{print $1 > \"dest\"}' file",
    "curl -sO https://example.invalid", "curl -sX POST https://example.invalid", "git branch new-branch", "git stash",
  ])("keeps %s exclusive even with explicit scheduling", commandLine => {
    for (const after of [[], [1]]) {
      const entry = bind([read(), command(commandLine, { after })])[1]!;
      expect(canShareBatch(entry.call, entry)).toBe(false);
    }
  });

  it.each(["node --version", "npm -v", "python3 --version", "git --version", "node.exe -v"])(
    "admits a simple version check without a scheduling hint: %s", command => {
      expect(canShareBatch({ name: "shell.exec", args: { command } }, undefined)).toBe(true);
    },
  );

  it.each(["node -p 1", "./custom --version", "git --version && touch out", "sudo node --version"])(
    "never infers independence for %s", command => {
      expect(canShareBatch({ name: "shell.exec", args: { command } }, undefined)).toBe(false);
    },
  );

  it("serializes rather than rejects commands that cannot share a slot", async () => {
    const { run, started, recorded } = batch([read(), command("sort -o out in"), read(), command("gpg --list-keys")]);
    const order: string[] = [];
    await run({ execute: async (call, id) => {
      order.push(`start-${id}`);
      await Promise.resolve();
      order.push(`end-${id}`);
      return receipt(call);
    } });
    expect(started).toEqual(["1", "2", "3", "4"]);
    expect(order).toEqual(started.flatMap(id => [`start-${id}`, `end-${id}`]));
    expect([...recorded.values()].map(r => r.ok)).toEqual([true, true, true, true]);
  });
});

describe("schedule binding", () => {
  it("keeps each selected call's reconciled id and original prerequisites when wire ids collide", () => {
    const entries = bindToolCalls({
      nativeToolCalls: [read(), command("node -p 2"), read([1])].map(call => ({ id: "duplicate", ...call })),
      visible: "", thinkContent: "", primaryCall: undefined,
    });
    const { bound, toRun, historyNativeCalls } = reconcileToolCallIds(entries, [entries[0]!, entries[2]!], []);
    expect(new Set(bound.map(entry => entry.id)).size).toBe(3);
    expect(toRun[1]?.id).toBe(historyNativeCalls[2]?.id);
    expect(toRun[1]?.call).toBe(entries[2]?.call);
    expect(toRun[1]).toMatchObject({ index: 1, callNumber: 3, prerequisites: [1], wireId: "duplicate" });
    expect(bound[2]?.index).toBe(2);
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
