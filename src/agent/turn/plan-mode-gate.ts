import type { ToolCall } from "../../types.js";
import {
  isPlanModeAllowedShellCommand,
  isPlanModeAllowedTool,
} from "../session-policy.js";
import { isScratchOnlyWrite } from "../scratch-write.js";
import { DEFAULT_IDENTITY, type Identity } from "../../identity.js";

export interface PlanModeGateInput {
  readonly call: ToolCall;
  readonly isPlanMode: boolean;
  readonly planApproved: boolean;
  readonly scratchDir: string;
  readonly mcpSafe: boolean;
  readonly identity?: Identity | undefined;
}

export type PlanModeGateDecision =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly reason: string };

const stringArg = (call: ToolCall, key: string): string => {
  const value = call.args[key];
  return typeof value === "string" ? value : "";
};

const terminalInputIsBlocked = (call: ToolCall): boolean => {
  if (call.args.kind !== "text") return false;
  const text = stringArg(call, "text");
  return text.trim() !== "" && !isPlanModeAllowedShellCommand(text);
};

const SHELL_INPUT_TOOLS = new Set(["shell.exec", "terminal.start", "terminal.send"]);

const shellIsBlocked = (call: ToolCall): boolean => {
  if (call.name === "terminal.send") return terminalInputIsBlocked(call);
  if (!SHELL_INPUT_TOOLS.has(call.name)) return false;
  return !isPlanModeAllowedShellCommand(stringArg(call, "command"));
};

export const PLAN_MODE_BLOCK_SUFFIX =
  "is blocked (gather-only). " +
  "Use any recon/enum/scan/research tool; do not write project files or run active exploits. " +
  "Put exploit/implement steps in plan.create tasks for after accept. " +
  "Accept the plan (y/i or /implement) to switch to agent and execute.";

export const PLAN_MODE_SHELL_BLOCK_REASON =
  "plan mode — this shell command writes files, scaffolds a project, or runs an exploit, so it is blocked until the plan is accepted. " +
  "Read-only shell commands stay available (ls, cat, rg, node -v, npm view, git status, …); send scratch output to /tmp or $TMPDIR. " +
  "Put implementation steps in plan.create tasks for after accept.";

const PLAN_MODE_BLOCK_SUFFIX_DEVELOPER =
  "is blocked (gather-only). " +
  "Use read-only inspection and research tools; do not write project files or run mutating commands. " +
  "Put implementation steps in plan.create tasks for after accept. " +
  "Accept the plan (y/i or /implement) to switch to agent and execute.";

const PLAN_MODE_SHELL_BLOCK_REASON_DEVELOPER =
  "plan mode — this shell command writes files, scaffolds a project, or mutates state, so it is blocked until the plan is accepted. " +
  "Read-only shell commands stay available (ls, cat, rg, node -v, npm view, git status, …); send scratch output to /tmp or $TMPDIR. " +
  "Put implementation steps in plan.create tasks for after accept.";

const blockReason = (call: ToolCall, identity: Identity | undefined): string => {
  const hacker = (identity ?? DEFAULT_IDENTITY) === "hacker";
  if (SHELL_INPUT_TOOLS.has(call.name)) {
    return hacker ? PLAN_MODE_SHELL_BLOCK_REASON : PLAN_MODE_SHELL_BLOCK_REASON_DEVELOPER;
  }
  return `plan mode — ${call.name} ${hacker ? PLAN_MODE_BLOCK_SUFFIX : PLAN_MODE_BLOCK_SUFFIX_DEVELOPER}`;
};

export const decidePlanModeGate = (
  input: PlanModeGateInput,
): PlanModeGateDecision => {
  if (!input.isPlanMode || input.planApproved) return { blocked: false };
  if (isScratchOnlyWrite(input.call, input.scratchDir)) {
    return { blocked: false };
  }
  const allowed =
    (isPlanModeAllowedTool(input.call.name) || input.mcpSafe) &&
    !shellIsBlocked(input.call);
  if (allowed) return { blocked: false };
  return { blocked: true, reason: blockReason(input.call, input.identity) };
};
