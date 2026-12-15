import type { ToolCall } from "../../../types.js";
import type { BoundCall, SingleToolResult } from "../contracts.js";
import type { RoundState } from "./round-state.js";
import type { RecordedToolResult } from "./round-recorder.js";

export interface GroupExecutionPorts {
  readonly round: RoundState;
  readonly isCancelled: () => boolean;
  readonly boundFor: (call: ToolCall) => BoundCall | undefined;
  readonly skillDeferrals?: ReadonlyMap<ToolCall, string>;
  readonly eventIdFor: (bound: BoundCall) => string;
  readonly replay: (bound: BoundCall, uiId: string) => RecordedToolResult | undefined;
  readonly execute: (call: ToolCall, uiId: string) => Promise<SingleToolResult>;
  readonly record: (bound: BoundCall, res: RecordedToolResult, uiId: string) => void;
  readonly remember: (bound: BoundCall, res: RecordedToolResult) => void;
}

type Prerequisites = Map<number, Promise<boolean>>;

function skipped(call: ToolCall, reason: string): RecordedToolResult {
  const output = `Skipped ${call.name}: ${reason} Nothing ran for this call.`;
  return { call, skipped: true, ok: false, result: { ok: false, output, exitCode: 1 }, contextOutput: output };
}

function prerequisiteSucceeded(receipt: RecordedToolResult): boolean {
  const { result, call } = receipt;
  if (!receipt.ok || receipt.aborted || receipt.blockOrCancel || result.partial || result.runFailure) return false;
  if (result.backgroundJob) return result.backgroundJob.status === "exited" && result.backgroundJob.exitCode === 0;
  if (call.name === "shell.exec") return !result.exitCode;
  return call.name !== "subagent.start" && call.name !== "terminal.start";
}

async function scheduleCall(
  ports: GroupExecutionPorts, success: Prerequisites, bound: BoundCall, uiId: string,
): Promise<RecordedToolResult> {
  const { call, prerequisites } = bound;
  const deferred = ports.skillDeferrals?.get(call);
  if (deferred) return skipped(call, deferred);
  if (prerequisites === "invalid") return skipped(call, "after must list unambiguous earlier 1-based call numbers in this response.");
  if (prerequisites?.length) {
    const ready = await Promise.all(prerequisites.map(number => success.get(number)));
    const failed = prerequisites.filter((_, i) => !ready[i]);
    if (failed.length) return skipped(call, `Prerequisite ${failed.join(", ")} did not finish successfully.`);
  }
  if (ports.isCancelled()) ports.round.aborted = true;
  if (ports.round.aborted) return skipped(call, "Turn aborted.");
  const receipt = ports.replay(bound, uiId) ?? await ports.execute(call, uiId);
  if (receipt.aborted) ports.round.aborted = true;
  return receipt;
}

async function runGroup(ports: GroupExecutionPorts, group: readonly ToolCall[], success: Prerequisites): Promise<boolean> {
  const pending = [];
  for (const call of group) {
    const bound = ports.boundFor(call);
    if (!bound) continue;
    const uiId = ports.eventIdFor(bound);
    const result = scheduleCall(ports, success, bound, uiId);
    success.set(bound.callNumber, result.then(prerequisiteSucceeded, () => false));
    pending.push({ bound, uiId, result });
  }
  const settled = await Promise.allSettled(pending.map(item => item.result));
  for (const [index, entry] of settled.entries()) {
    if (entry.status === "rejected") continue;
    const { bound, uiId } = pending[index]!;
    const receipt = entry.value;
    ports.record(bound, receipt, uiId);
    if (receipt.skipped) continue;
    if (!receipt.suppressedRepeat) ports.remember(bound, receipt);
    if (bound.call.name === "plan.create" && !receipt.ok) return false;
  }
  const failure = settled.find(entry => entry.status === "rejected");
  if (failure) throw failure.reason;
  return true;
}

export async function executeToolGroups(ports: GroupExecutionPorts, groups: readonly (readonly ToolCall[])[]): Promise<void> {
  const success: Prerequisites = new Map();
  for (const group of groups) {
    if (ports.round.aborted || ports.round.awaitingPlanApproval) break;
    if (!await runGroup(ports, group, success)) break;
  }
}
