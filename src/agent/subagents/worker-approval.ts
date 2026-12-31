import type { ToolCall } from "../../types.js";
import { interactiveStdinKind } from "../../tools/shell.js";

export function requiresWorkerConsent(call: ToolCall): boolean {
  if (call.name === "creds.get") return true;
  if (call.name !== "shell.exec" || typeof call.args.command !== "string") return false;
  return interactiveStdinKind(call.args.command) === "elevate";
}
