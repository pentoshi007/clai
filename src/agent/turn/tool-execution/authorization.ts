import type { ToolCall } from "../../../types.js";
import type { SessionPolicy } from "../../session-policy.js";
import type { SingleToolResult } from "../contracts.js";
import { getConfig } from "../../../store/config.js";
import { isPentestToolCall } from "../../../safety/classifier.js";
import { filesystemPermission } from "../../../safety/filesystem-permissions.js";
import type { ConfirmPort } from "../../confirm-port.js";
import {
  confirmToolExecution,
  ensurePentestAuthorization,
  restoreInteractiveStdin,
} from "../../confirm-port.js";

export interface ToolAuthorizationPorts {
  readonly autoConfirm: boolean;
  readonly session: SessionPolicy;
  readonly confirmPort: ConfirmPort;
  readonly acquirePrompt: () => Promise<() => void>;
  readonly writeToolBlocked: (
    toolEventId: string,
    toolName: string,
    reason: string,
  ) => void;
  readonly emitToolResult: (
    toolEventId: string,
    result: { ok: boolean; output: string; exitCode?: number },
    contextOutput: string,
  ) => void;
}

export interface ToolAuthorizationInput {
  readonly call: ToolCall;
  readonly toolEventId: string;
  readonly parentSignal: AbortSignal;
  readonly level: "safe" | "confirm" | "block";
  readonly reason: string;
}

export type ToolAuthorizationOutcome =
  | { readonly kind: "proceed"; readonly pentestJustConfirmed: boolean }
  | { readonly kind: "stop"; readonly result: SingleToolResult };

export const requiresPathConfirmation = (call: ToolCall): boolean =>
  filesystemPermission(call, getConfig().permissions) === "confirm";

const blockedByClassifier = (
  input: ToolAuthorizationInput,
  ports: ToolAuthorizationPorts,
): ToolAuthorizationOutcome => {
  ports.writeToolBlocked(input.toolEventId, input.call.name, input.reason);
  const message = `Blocked: ${input.call.name} — ${input.reason}`;
  return {
    kind: "stop",
    result: {
      ok: false,
      call: input.call,
      result: { ok: false, output: message, exitCode: 1 },
      contextOutput: `${message}\nThis tool call did not run. Continue the task using a safer allowed method; do not retry the same blocked command unchanged.`,
    },
  };
};

const refused = (
  input: ToolAuthorizationInput,
  ports: ToolAuthorizationPorts,
  lastAnswer: string,
): ToolAuthorizationOutcome => {
  ports.writeToolBlocked(input.toolEventId, input.call.name, lastAnswer);
  return {
    kind: "stop",
    result: {
      ok: false,
      call: input.call,
      result: { ok: false, output: lastAnswer, exitCode: 1 },
      contextOutput: lastAnswer,
      lastAnswer,
      blockOrCancel: true,
    },
  };
};

const runPrompts = async (
  input: ToolAuthorizationInput,
  ports: ToolAuthorizationPorts,
  forceConfirm: boolean,
  network: boolean,
): Promise<ToolAuthorizationOutcome> => {
  const { call, parentSignal: signal } = input;
  const { session, confirmPort, autoConfirm } = ports;
  signal.throwIfAborted();
  const origin = { requester: "main" as const, signal };
  const pentestJustConfirmed = network && !getConfig().pentestAuthorized && !session.pentestAuthorized.value;
  if (pentestJustConfirmed) {
    const authorized = await ensurePentestAuthorization(call, autoConfirm, session, confirmPort, origin);
    restoreInteractiveStdin();
    signal.throwIfAborted();
    if (!authorized) return refused(input, ports, "Pentest authorization not confirmed.");
  }
  if (input.level === "confirm" || forceConfirm) {
    const confirmed = await confirmToolExecution(call, !forceConfirm && autoConfirm, session, confirmPort, {
      ...origin, forceConfirm, reason: input.reason,
    });
    restoreInteractiveStdin();
    signal.throwIfAborted();
    if (!confirmed) return refused(input, ports, "Cancelled.");
  }
  return { kind: "proceed", pentestJustConfirmed };
};

export const authorizeToolExecution = async (
  input: ToolAuthorizationInput,
  ports: ToolAuthorizationPorts,
): Promise<ToolAuthorizationOutcome> => {
  if (input.level === "block") return blockedByClassifier(input, ports);
  input.parentSignal.throwIfAborted();
  const network = isPentestToolCall(input.call);
  const forceConfirm = requiresPathConfirmation(input.call);
  if (!network && !forceConfirm && input.level === "safe") return { kind: "proceed", pentestJustConfirmed: false };
  const releasePrompt = await ports.acquirePrompt();
  try {
    return await runPrompts(input, ports, forceConfirm, network);
  } finally {
    releasePrompt();
  }
};
