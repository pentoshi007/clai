import type { CompletionRequest, CompletionResult } from "../../src/types.js";

export function declaredAnswer(request: CompletionRequest, answer: string, onToken: (token: string) => void): CompletionResult {
  const call = { name: "turn.end", args: { reason: "answered" } };
  const route = { provider: request.provider ?? "openai", model: request.model ?? "gpt-4o-mini" };
  if (request.tools?.length) {
    onToken(answer);
    return { ...route, text: answer, toolCalls: [{ ...call, id: `end-${request.messages.length}` }], finishReason: "tool_calls" };
  }
  const text = `${answer}\n\`\`\`tool\n${JSON.stringify(call)}\n\`\`\``;
  onToken(text);
  return { ...route, text, finishReason: "stop" };
}
