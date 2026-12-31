import type { QuestionPort } from "../../../app/ports/question-port.js";
import type { ToolCall } from "../../../types.js";
import { formatUserAnswers } from "./question-answers.js";
import { parseUserQuestions, USER_ASK_SKIPPED, USER_ASK_UNAVAILABLE } from "../../../tools/user-ask.js";

export interface UserQuestionPorts {
  readonly ask: QuestionPort["ask"] | undefined;
  readonly identity?: import("../../../identity.js").Identity | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly acquirePrompt: (signal?: AbortSignal) => Promise<() => void>;
}

export interface UserQuestionResult {
  readonly ok: boolean;
  readonly output: string;
}

export const askUserQuestions = async (
  ports: UserQuestionPorts,
  call: ToolCall,
): Promise<UserQuestionResult> => {
  const request = parseUserQuestions(call.args);
  if (typeof request === "string") return { ok: false, output: `user.ask failed: ${request}` };
  if (!ports.ask) return { ok: false, output: USER_ASK_UNAVAILABLE };
  const { signal } = ports;
  const release = await ports.acquirePrompt(signal);
  try {
    if (signal?.aborted) return { ok: true, output: USER_ASK_SKIPPED };
    const answers = await ports.ask(signal ? { ...request, signal } : request);
    if (!answers || signal?.aborted) return { ok: true, output: USER_ASK_SKIPPED };
    return { ok: true, output: await formatUserAnswers(request, answers, ports.identity !== "hacker") };
  } catch {
    return { ok: false, output: "Could not submit the answers. Check required values and local credential storage. No answers were shared." };
  } finally {
    release();
  }
};
