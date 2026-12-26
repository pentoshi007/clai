import type { ToolCall, ToolResult } from "../../src/types.js";
import { groupToolCallsForExecution } from "../../src/agent/tool-call-parser.js";
import { bindToolCalls } from "../../src/agent/turn/loop/call-binding.js";
import { batchLane } from "../../src/agent/turn/loop/call-scheduling.js";
import { executeToolGroups, type GroupExecutionPorts } from "../../src/agent/turn/loop/group-execution.js";
import type { RecordedToolResult } from "../../src/agent/turn/loop/round-recorder.js";
import { createRoundState } from "../../src/agent/turn/loop/round-state.js";

export const command = (command: string, args: ToolCall["args"] = {}): ToolCall => ({
  name: "shell.exec", args: { command, after: [], ...args },
});
export const bind = (calls: ToolCall[], visible = "") => bindToolCalls({
  nativeToolCalls: calls.map((call, index) => ({ id: String(index + 1), ...call })),
  visible, thinkContent: "", primaryCall: undefined,
});
export const receipt = (call: ToolCall, result: Partial<ToolResult> = {}) => ({
  call, ok: result.ok ?? true, result: { ok: true, output: "receipt", ...result }, contextOutput: "receipt",
});

export function batch(calls: ToolCall[] | string, limit = 8) {
  const bound = typeof calls === "string" ? bind([], calls) : bind(calls);
  const bindings = new Map(bound.map(entry => [entry.call, entry]));
  const groups = groupToolCallsForExecution([...bindings.keys()], call => batchLane(call, bindings.get(call)), limit);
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
