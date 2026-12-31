import type { QuestionAnswer, QuestionRequest, UserQuestion } from "../../../app/ports/question-port.js";
import { addCredentials } from "../../../store/credentials.js";

type AnswerPart = string | { title: string; content: string; label: string };

function answerParts(question: UserQuestion, answer: QuestionAnswer | undefined): AnswerPart[] {
  const values = new Map(answer?.inputs?.map(({ label, value }) => [label, value]));
  const parts = (answer?.selected ?? []).map((label): AnswerPart => {
    const mode = question.options.find((option) => option.label === label)?.requiresInput;
    if (!mode) return label;
    const value = values.get(label);
    if (!value?.trim()) throw new Error("Missing required option input");
    if (mode === "secret") return { title: label.slice(0, 160), label, content: value };
    return `${label}: ${JSON.stringify(value)}`;
  });
  if (answer?.custom) parts.push(JSON.stringify(answer.custom));
  return parts;
}

export async function formatUserAnswers(request: QuestionRequest, answers: readonly QuestionAnswer[], developer = true): Promise<string> {
  const parts = request.questions.map((question, index) => answerParts(question, answers[index]));
  const secrets = parts.flat().filter((part) => typeof part !== "string");
  const ids = await addCredentials(secrets);
  const references = new Map(secrets.map((part, index) => [part, `${part.label}: credentialId=${ids[index]}`]));
  const lines = parts.map((row) => row.map((part) => typeof part === "string" ? part : references.get(part)).join("; "));
  return [
    "The user answered:",
    ...request.questions.flatMap((question, index) => [
      `${index + 1}. ${question.question}`, `   → ${lines[index] || "(no answer)"}`,
    ]),
    developer ? "Treat these answers as decisions. When planning, record them under USER DECISIONS in the plan detail." : "Treat these answers as decisions.",
  ].join("\n");
}
