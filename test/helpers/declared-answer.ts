import type { CompletionRequest, CompletionResult } from "../../src/types.js";

export function declaredAnswer(request: CompletionRequest, answer: string, onToken: (token: string) => void): CompletionResult {
  const route = { provider: request.provider ?? "openai", model: request.model ?? "gpt-4o-mini" };
  onToken(answer);
  return { ...route, text: answer, finishReason: "stop" };
}
