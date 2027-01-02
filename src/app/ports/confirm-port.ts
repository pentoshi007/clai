import type { ToolCall } from "../../types.js";

import type { PromptOrigin } from "./prompt-origin.js";

export interface ToolConfirmationContext extends PromptOrigin {
  readonly reason: string;
}

export interface ConfirmationPort {
  confirmTool(call: ToolCall, context?: ToolConfirmationContext): Promise<boolean>;
  confirmPentest(call?: ToolCall, origin?: PromptOrigin): Promise<boolean>;
  confirmAgentSwitch?(info: {
    reason: string;
    tools: string[];
  }): Promise<boolean>;
}
