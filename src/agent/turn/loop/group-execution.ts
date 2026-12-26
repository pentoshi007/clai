import os from "node:os";
import { createVerificationOrder } from "./verification-command.js";
import type { ToolCall } from "../../../types.js";
import type { groupToolCallsForExecution } from "../../tool-call-parser.js";
import type { BoundCall, SingleToolResult } from "../contracts.js";
import type { RoundState } from "./round-state.js";
import type { RecordedToolResult } from "./round-recorder.js";

export interface GroupExecutionPorts {
  readonly round: RoundState;
  readonly isCancelled: () => boolean;
  readonly boundFor: (call: ToolCall) => BoundCall | undefined;
  readonly eventIdFor: (bound: BoundCall) => string;
  readonly replay: (bound: BoundCall, uiId: string) => RecordedToolResult | undefined;
  readonly execute: (call: ToolCall, uiId: string) => Promise<SingleToolResult>;
  readonly record: (bound: BoundCall, res: RecordedToolResult, uiId: string) => void;
  readonly remember: (bound: BoundCall, res: RecordedToolResult) => void;
}

type Completion = { succeeded: boolean; running?: boolean };
type Prerequisites = Map<number, Promise<Completion>>;

const MEMORY_PER_SLOT = 256 * 1024 ** 2;

function executionCapacity(limit: number): number {
  if (limit <= 1) return 1;
  try {
    const cpus = os.availableParallelism();
    const memory = process.availableMemory();
    if (!Number.isSafeInteger(cpus) || !Number.isFinite(memory)) return 1;
    const slots = Math.min(limit, cpus, Math.floor(memory / MEMORY_PER_SLOT));
    return Math.max(1, slots);
  } catch {
    return 1;
  }
}

function skipped(call: ToolCall, reason: string): RecordedToolResult {
  const output = `Skipped ${call.name}: ${reason} Nothing ran for this call.`;
  return { call, skipped: true, ok: false, result: { ok: false, output, exitCode: 1 }, contextOutput: output };
}

function prerequisiteSucceeded(receipt: RecordedToolResult, exitLabel?: string): boolean {
  const { result, call } = receipt;
  if (!receipt.ok || receipt.aborted || receipt.blockOrCancel || result.partial || result.runFailure) return false;
  if (result.backgroundJob) return result.backgroundJob.status === "exited" && result.backgroundJob.exitCode === 0;
  if (call.name === "shell.exec") return shellSucceeded(result, exitLabel);
  return call.name !== "subagent.start" && call.name !== "terminal.start";
}

function shellSucceeded(result: RecordedToolResult["result"], exitLabel?: string): boolean {
  if (result.exitCode) return false;
  return !exitLabel || result.output.trimEnd().endsWith(`${exitLabel}=0`);
}

function createDispatch(ports: GroupExecutionPorts, concurrency: number) {
  let available = concurrency;
  const waiting: (() => void)[] = [];
  return async (bound: BoundCall, uiId: string): Promise<RecordedToolResult> => {
    if (available > 0) available--;
    else await new Promise<void>(resume => waiting.push(resume));
    try {
      if (ports.isCancelled()) ports.round.aborted = true;
      if (ports.round.aborted) return skipped(bound.call, "Turn aborted.");
      const receipt = ports.replay(bound, uiId) ?? await ports.execute(bound.call, uiId);
      if (receipt.aborted) ports.round.aborted = true;
      return receipt;
    } finally {
      const resume = waiting.shift();
      if (resume) resume();
      else available++;
    }
  };
}

async function scheduleCall(
  dispatch: ReturnType<typeof createDispatch>, success: Prerequisites, bound: BoundCall, uiId: string,
): Promise<RecordedToolResult> {
  const { call, prerequisites } = bound;
  if (prerequisites === "invalid") return skipped(call, "after must list unambiguous earlier 1-based call numbers in this response.");
  const failed: number[] = [];
  for (const position of prerequisites ?? []) {
    if (!(await success.get(position))?.succeeded) failed.push(position);
  }
  if (failed.length) return skipped(call, `Prerequisite ${failed.join(", ")} did not finish successfully.`);
  return dispatch(bound, uiId);
}

function createQueue() {
  const reserve = createVerificationOrder();
  const success: Prerequisites = new Map();
  const run = async (dispatch: ReturnType<typeof createDispatch>, bound: BoundCall, uiId: string) => {
    const waits = reserve(bound.verification, bound.callNumber, Array.isArray(bound.prerequisites));
    for (const owner of waits) {
      if (!(await success.get(owner))?.running) continue;
      const receipt = skipped(bound.call, `Call ${owner} still holds a shared resource in the background.`);
      return { receipt, completion: { succeeded: false, running: true } };
    }
    const receipt = await scheduleCall(dispatch, success, bound, uiId);
    const succeeded = prerequisiteSucceeded(receipt, bound.verification?.exitLabel);
    const running = receipt.result.backgroundJob?.status === "running";
    return { receipt, completion: { succeeded, running } };
  };
  return (dispatch: ReturnType<typeof createDispatch>, bound: BoundCall, uiId: string) => {
    const result = run(dispatch, bound, uiId).catch((reason: unknown) => ({ reason, completion: { succeeded: false } }));
    success.set(bound.callNumber, result.then(outcome => outcome.completion));
    return { bound, uiId, result };
  };
}

async function runGroup(
  ports: GroupExecutionPorts, group: readonly ToolCall[], queueCall: ReturnType<typeof createQueue>, concurrency: number,
): Promise<boolean> {
  const capacity = executionCapacity(Math.min(concurrency, group.length));
  const dispatch = createDispatch(ports, capacity);
  const lookahead = capacity === 1 ? 1 : capacity * 4;
  const pending: ReturnType<typeof queueCall>[] = [];
  let failure: { reason: unknown } | undefined;
  let proceed = true;

  const recordNext = async () => {
    const { bound, uiId, result } = pending.shift()!;
    const outcome = await result;
    if ("reason" in outcome) {
      failure ??= outcome;
      return;
    }
    const { receipt } = outcome;
    ports.record(bound, receipt, uiId);
    if (receipt.skipped) return;
    if (!receipt.suppressedRepeat) ports.remember(bound, receipt);
    if (bound.call.name === "plan.create" && !receipt.ok) proceed = false;
  };

  try {
    for (const call of group) {
      if (ports.round.aborted || !proceed) break;
      const bound = ports.boundFor(call);
      if (!bound) continue;
      pending.push(queueCall(dispatch, bound, ports.eventIdFor(bound)));
      if (pending.length === lookahead) await recordNext();
    }
    while (pending.length) await recordNext();
  } catch (error) {
    ports.round.aborted = true;
    await Promise.all(pending.map(item => item.result));
    throw error;
  }
  if (failure) throw failure.reason;
  return proceed;
}

export async function executeToolGroups(
  ports: GroupExecutionPorts, { groups, concurrency }: ReturnType<typeof groupToolCallsForExecution>,
): Promise<void> {
  const queueCall = createQueue();
  for (const group of groups) {
    if (ports.round.aborted || ports.round.awaitingPlanApproval) break;
    if (!await runGroup(ports, group, queueCall, concurrency)) break;
  }
}
