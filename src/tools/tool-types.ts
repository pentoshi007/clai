import type { ChatMessage, ProviderId, ToolResult } from "../types.js";
import type { SecretPort } from "../app/ports/secret-port.js";
import type { JobMonitorMetadata } from "./jobs.js";
import type { FileGuard } from "./fs/file-versions.js";

export interface ToolRunOptions {
  signal?: AbortSignal | undefined;
  onOutput?: ((chunk: string, stream: "stdout" | "stderr") => void) | undefined;
  llmProvider?: ProviderId | undefined;
  llmModel?: string | undefined;
  fetchInlineBytes?: number | undefined;
  requestSecret?: SecretPort["request"] | undefined;
  confirmed?: boolean | undefined;
  userPrompt?: string | undefined;
  userMessages?: readonly ChatMessage[] | undefined;
  sessionId?: string | undefined;
  taskId?: string | undefined;
  parentTaskId?: string | undefined;
  delegationId?: string | undefined;
  wakeOnCompletion?: boolean | undefined;
  monitor?: JobMonitorMetadata | undefined;
  engagementAuthorization?: { target: string; expiresAt?: string | undefined } | undefined;
  env?: Readonly<Record<string, string>> | undefined;
  fileGuard?: FileGuard | undefined;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  options?: ToolRunOptions,
) => Promise<ToolResult>;
