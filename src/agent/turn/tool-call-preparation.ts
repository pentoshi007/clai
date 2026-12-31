import { stat } from "node:fs/promises";
import type { Mode, ToolCall, ToolResult } from "../../types.js";
import type { SalvagedWrite } from "../tool-call-parser.js";
import {
  elidedStubReuseMessage,
  findElidedStubArg,
} from "../../agent/message-slim.js";
import { resolveFsToolPath } from "../../tools/fs.js";
import type { SingleToolResult } from "./contracts.js";
import type { McpRuntime } from "../../mcp/runtime.js";

export interface InvalidToolCall {
  readonly reason: string;
  readonly result: ToolResult;
}

type McpToolLookup = Pick<McpRuntime, "getTool" | "unavailableToolMessage">;

const mcpCallDetail = (
  name: unknown,
  args: unknown,
  mcpRuntime: McpToolLookup | undefined,
  mode: Mode | undefined,
): string => {
  if (typeof name !== "string" || !name.trim()) return 'The "name" field must be the exact MCP tool name returned by mcp.tools.';
  if (!args || typeof args !== "object" || Array.isArray(args)) return 'The "arguments" field must be a JSON object matching the tool schema.';
  if (!mcpRuntime) return "The MCP runtime is unavailable for this turn.";
  const tool = mcpRuntime.getTool(name);
  if (tool) return `Use the exact target name ${JSON.stringify(tool.canonicalName)} with the same arguments.`;
  return mcpRuntime.unavailableToolMessage(name, mode === "ask" || mode === "plan");
};

export const invalidToolCall = (
  call: ToolCall,
  mcpRuntime?: McpToolLookup,
  mode?: Mode,
): InvalidToolCall | undefined => {
  if (call.args?.__nativeParseError) {
    const raw = String(call.args._raw ?? "").slice(0, 200);
    const reason =
      "Tool call arguments were not valid JSON (truncated or malformed). " +
      "Retry with smaller content, or use fs.writeMany / fs.append continuation. " +
      (raw ? `Partial: ${raw}` : "");
    return { reason, result: { ok: false, output: reason, exitCode: 1 } };
  }
  if (call.name === "mcp.call") {
    const detail = mcpCallDetail(call.args.name, call.args.arguments, mcpRuntime, mode);
    const reason =
      "mcp.call requires an active MCP tool's exact dotted or wire name and an arguments object. " + detail;
    return { reason, result: { ok: false, output: reason, exitCode: 1 } };
  }
  const elidedStub = findElidedStubArg(call.args);
  if (!elidedStub) return undefined;
  const reason = elidedStubReuseMessage(elidedStub.key);
  return { reason, result: { ok: false, output: reason, exitCode: 1 } };
};

export interface PromptMutex {
  readonly acquire: (signal?: AbortSignal) => Promise<() => void>;
}

export const createPromptMutex = (): PromptMutex => {
  const waiting = new Set<() => void>();
  let busy = false;
  return {
    acquire: signal => new Promise(resolve => {
      const cancel = () => {
        waiting.delete(grant);
        resolve(() => undefined);
      };
      const grant = () => {
        signal?.removeEventListener("abort", cancel);
        waiting.delete(grant);
        busy = true;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          busy = false;
          waiting.values().next().value?.();
        });
      };
      if (signal?.aborted) return cancel();
      if (!busy) return grant();
      waiting.add(grant);
      signal?.addEventListener("abort", cancel, { once: true });
    }),
  };
};

export const salvagedWriteCall = (salvaged: SalvagedWrite): ToolCall => {
  const args: Record<string, unknown> = {
    path: salvaged.path,
    content: salvaged.content,
  };
  if (salvaged.operation === "append") {
    args.position = "end";
    if (typeof salvaged.expectedPriorBytes === "number") {
      args.expectedPriorBytes = salvaged.expectedPriorBytes;
    }
  }
  return {
    name: salvaged.operation === "append" ? "fs.append" : "fs.write",
    args,
  };
};

export interface SalvagedWriteReceipt {
  readonly ok: boolean;
  readonly cancelled: boolean;
  readonly output: string;
  readonly bytesOnDisk: number;
}

export const readSalvagedWriteReceipt = async (
  salvaged: SalvagedWrite,
  executed: SingleToolResult,
): Promise<SalvagedWriteReceipt> => {
  const ok = executed.ok && executed.result.ok;
  let bytesOnDisk = Buffer.byteLength(salvaged.content, "utf8");
  if (ok) {
    try {
      const stats = await stat(resolveFsToolPath(salvaged.path));
      bytesOnDisk = stats.size;
    } catch {
    }
  }
  return {
    ok,
    cancelled: Boolean(executed.blockOrCancel),
    output: executed.result.output,
    bytesOnDisk,
  };
};
