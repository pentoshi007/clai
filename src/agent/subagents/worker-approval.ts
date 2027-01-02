import type { ToolCall } from "../../types.js";
import { interactiveStdinKind } from "../../tools/shell.js";
import { classifyToolCall, isPentestToolCall } from "../../safety/classifier.js";
import { filesystemPermission } from "../../safety/filesystem-permissions.js";
import { getConfig } from "../../store/config.js";
import type { SubagentToolAuthorizer } from "./types.js";

export function requiresWorkerConsent(call: ToolCall): boolean {
  if (call.name === "creds.get") return true;
  if (call.name !== "shell.exec" && call.name !== "terminal.start") return false;
  return typeof call.args.command === "string" && interactiveStdinKind(call.args.command) === "elevate";
}

export async function authorizeWorkerCall(call: ToolCall, authorize: SubagentToolAuthorizer | undefined, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const decision = classifyToolCall(call);
  if (decision.level === "block") throw new Error(`Blocked: ${call.name} — ${decision.reason}. Use a safer allowed method.`);
  const gated = decision.level === "confirm" || requiresWorkerConsent(call) || isPentestToolCall(call)
    || filesystemPermission(call, getConfig().permissions) === "confirm";
  if (!gated) return;
  const approved = await authorize?.(call, decision, { signal });
  signal?.throwIfAborted();
  if (approved) return;
  const reason = decision.level === "confirm" ? decision.reason : "Required session or operation approval was not granted";
  throw new Error(`Denied by the session permission policy: ${call.name} — ${reason}. Report what remains under Handoff.`);
}
