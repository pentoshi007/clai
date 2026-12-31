import { runToolCall } from "../../tools/registry.js";
import type { ToolCall, ToolResult } from "../../types.js";
import { boundedOutput, executeReadOnlyCall, prepareReadOnlyCall, TOOL_OUTPUT_LIMIT } from "./read-only-tools.js";
import { executeImplementCall, prepareImplementCall, type ImplementCallContext } from "./implement-tools.js";
import { executeHackerCall, prepareHackerCall, type HackerCallContext } from "./hacker-tools.js";
import { researchReadIdentity, type ReadIdentity, type ResearchEvidence } from "./research-evidence.js";
import { isSessionTool, type SessionTools } from "./session-tools.js";
import { isSubagentMcpCallName, type SubagentMcp } from "./worker-mcp.js";
import { settleOperation } from "./worker-stream.js";
import type { WorkerActivity } from "./worker-activity.js";
import type { WorkerSlice } from "./worker-budget.js";
import type { SubagentModelRoute } from "./model-chain.js";
import type { SubagentWorkerInput } from "./types.js";

const NETWORK_READS: ReadonlySet<string> = new Set(["web.search", "web.fetch"]);
const NETWORK_READ_CONCURRENCY = 6;

function distinctNetworkReads(calls: readonly ToolCall[]): ToolCall[] {
  const distinct = new Map<string, ToolCall>();
  for (const call of calls) {
    const key = JSON.stringify([call.name, call.args]);
    if (NETWORK_READS.has(call.name) && !distinct.has(key)) distinct.set(key, call);
  }
  return [...distinct.values()].slice(0, NETWORK_READ_CONCURRENCY);
}

export interface ToolExecution {
  readonly result: ToolResult;
  readonly ran: boolean;
}

interface Dispatch {
  readonly result: ToolResult;
  readonly read?: ReadIdentity | undefined;
}

interface Execution extends Dispatch {
  readonly ran: boolean;
  readonly unannounced: boolean;
}

export interface WorkerToolPorts {
  readonly root: string;
  readonly signal: AbortSignal;
  readonly slice: WorkerSlice;
  readonly sessionId: string;
  readonly implement?: ImplementCallContext | undefined;
  readonly hacker?: HackerCallContext | undefined;
  readonly research?: ResearchEvidence | undefined;
  readonly session: SessionTools;
  readonly mcp?: SubagentMcp | undefined;
  readonly activity: WorkerActivity;
  readonly emit: SubagentWorkerInput["emit"];
  readonly route: () => SubagentModelRoute;
}

export class WorkerTools {
  private readonly prefetched = new WeakMap<ToolCall, Promise<Execution>>();

  constructor(private readonly ports: WorkerToolPorts) {}

  prefetch(calls: readonly ToolCall[], next: number): void {
    if (!this.ports.research) return;
    const reads = distinctNetworkReads(calls.slice(next));
    if (reads.length < 2 || this.ports.slice.remainingCalls <= calls.length - next) return;
    for (const call of reads) {
      const index = calls.indexOf(call);
      this.ports.activity.startTool(index, call);
      const running = this.execute(call, index, true);
      running.catch(() => undefined);
      this.prefetched.set(call, running);
    }
  }

  async run(call: ToolCall, index: number): Promise<ToolExecution> {
    this.ports.activity.startTool(index, call);
    const execution = await (this.prefetched.get(call) ?? this.execute(call, index, false));
    if (execution.unannounced) this.announce(call);
    const result = this.ports.research?.observe(execution.read, execution.result) ?? execution.result;
    return { result, ran: execution.ran };
  }

  private async execute(call: ToolCall, index: number, quiet: boolean): Promise<Execution> {
    const { signal, slice, implement } = this.ports;
    let unannounced = false;
    const dispatched = (): void => {
      slice.noteDispatch(call);
      if (quiet) unannounced = true;
      else this.announce(call);
    };
    try {
      const outcome = await settleOperation(signal, () => this.dispatch(call, index, dispatched), implement ? undefined : slice.signal);
      return { ...outcome, ran: true, unannounced };
    } catch (error) {
      signal.throwIfAborted();
      return { result: { ok: false, output: error instanceof Error ? error.message : String(error) }, ran: false, unannounced };
    }
  }

  private async mcpDispatch(call: ToolCall, index: number, dispatched: () => void): Promise<Dispatch | undefined> {
    const { mcp } = this.ports;
    if (mcp && mcp.handles(call)) {
      dispatched();
      return { result: await mcp.run(call, this.runOptions(call, index)) };
    }
    if (!mcp && isSubagentMcpCallName(call.name)) {
      dispatched();
      return { result: { ok: false, exitCode: 1, output: "MCP tools are not available in this subagent session (no MCP runtime attached). Use shell.exec, web.search or web.fetch instead." } };
    }
    return undefined;
  }

  private async dispatch(call: ToolCall, index: number, dispatched: () => void): Promise<Dispatch> {
    const { root, signal, implement, hacker, research, session } = this.ports;
    if (isSessionTool(call.name)) {
      dispatched();
      return { result: await session.run(call) };
    }
    const mcpOutcome = await this.mcpDispatch(call, index, dispatched);
    if (mcpOutcome) return mcpOutcome;
    const safe = implement ? await prepareImplementCall(implement, call) : hacker ? await prepareHackerCall(hacker, call) : await prepareReadOnlyCall(root, call);
    signal.throwIfAborted();
    const read = research && researchReadIdentity(safe);
    const cached = research?.reuse(read);
    if (cached) return { result: cached };
    dispatched();
    const options = this.runOptions(call, index);
    const result = implement
      ? await executeImplementCall(implement, safe, runToolCall, options)
      : hacker
        ? await executeHackerCall(hacker, safe, runToolCall, options)
        : await executeReadOnlyCall(root, safe, runToolCall, options);
    signal.throwIfAborted();
    return { result, read };
  }

  private runOptions(call: ToolCall, index: number) {
    const { signal, sessionId, activity } = this.ports;
    const { provider, model } = this.ports.route();
    return {
      signal,
      sessionId,
      onOutput: (chunk: string) => { if (!signal.aborted) activity.toolOutput(index, call, chunk); },
      llmProvider: provider,
      llmModel: model,
      fetchInlineBytes: TOOL_OUTPUT_LIMIT - 128,
    };
  }

  private announce(call: ToolCall): void {
    this.ports.emit({ kind: "tool", text: boundedOutput(`Calling ${call.name}: ${JSON.stringify(call.args)}`) });
  }
}
