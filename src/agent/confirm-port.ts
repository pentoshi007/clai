import { getConfig } from "../store/config.js";
import { isPentestToolCall } from "../safety/classifier.js";
import { filesystemPermissionDecision } from "../safety/filesystem-permissions.js";
import { DEFAULT_PERMISSION_MODE } from "../safety/permission-mode.js";
import type { ConfirmationPort } from "../app/ports/confirm-port.js";
import type { PromptOrigin } from "../app/ports/prompt-origin.js";
import {
  createStdioConfirmPort,
  createStdioSecretPort,
} from "../noninteractive/stdio-confirm-port.js";
import { restoreInteractiveStdin } from "../noninteractive/readline-prompts.js";
import type { ToolCall } from "../types.js";
import type { SessionPolicy } from "./session-policy.js";

export { restoreInteractiveStdin };

export type ConfirmPort = ConfirmationPort;

export const stdioConfirmPort: ConfirmPort = createStdioConfirmPort();

const requestStdioSecret = createStdioSecretPort();

export async function stdioSecretRequester(request: Parameters<typeof requestStdioSecret>[0]): Promise<string | undefined> {
  return requestStdioSecret(request);
}

export async function ensurePentestAuthorization(
  call: ToolCall,
  autoConfirm: boolean,
  session: SessionPolicy,
  confirmPort: ConfirmPort | undefined,
  origin?: PromptOrigin,
): Promise<boolean> {
  if (origin?.signal?.aborted) return false;
  if (!isPentestToolCall(call)) return true;
  const config = getConfig();
  const mode = config.permissions ?? DEFAULT_PERMISSION_MODE;
  if (mode !== "default") return true;
  if (config.pentestAuthorized || session.pentestAuthorized.value) return true;
  const approved = autoConfirm || await confirmPort?.confirmPentest(call, origin);
  if (!approved || origin?.signal?.aborted) return false;
  session.pentestAuthorized.value = true;
  return true;
}

function toolPromptReason(call: ToolCall, session: SessionPolicy, autoConfirm: boolean, forceConfirm: boolean, reason: string): string | undefined {
  const config = getConfig();
  const mode = config.permissions ?? DEFAULT_PERMISSION_MODE;
  const filesystem = filesystemPermissionDecision(call, mode);
  if (filesystem.permission === "confirm") return filesystem.reason;
  if (filesystem.permission === "allow" || mode !== "default") return;
  if (forceConfirm) return reason;
  if (autoConfirm || session.allow.has(call.name) || config.allowAlwaysTools.includes(call.name)) return;
  return reason;
}

export async function confirmToolExecution(
  call: ToolCall,
  autoConfirm: boolean,
  session: SessionPolicy,
  confirmPort: ConfirmPort | undefined,
  options: PromptOrigin & { forceConfirm?: boolean | undefined; reason?: string | undefined } = {},
): Promise<boolean> {
  const { reason, forceConfirm, ...origin } = options;
  if (origin.signal?.aborted) return false;
  const message = toolPromptReason(call, session, autoConfirm, Boolean(forceConfirm), reason || "Default permissions require approval for this tool.");
  if (!message) return true;
  const approved = await confirmPort?.confirmTool(call, { ...origin, reason: message });
  return Boolean(approved && !origin.signal?.aborted);
}
