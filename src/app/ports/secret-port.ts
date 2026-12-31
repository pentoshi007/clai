import type { PromptOrigin } from "./prompt-origin.js";

import type { ToolCall } from "../../types.js";

export interface SecretRequest extends PromptOrigin {
  readonly title: string;
  readonly prompt: string;
  readonly operation?: ToolCall | undefined;
}

export interface SecretPort {
  request(request: SecretRequest): Promise<string | undefined>;
}
