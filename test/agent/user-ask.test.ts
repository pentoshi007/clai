import { describe, expect, it, vi } from "vitest";
import { createPromptMutex } from "../../src/agent/turn/tool-call-preparation.js";
import * as credentials from "../../src/store/credentials.js";
import type { QuestionAnswer, QuestionRequest } from "../../src/app/ports/question-port.js";
import { askUserQuestions, type UserQuestionPorts } from "../../src/agent/turn/tool-execution/user-questions.js";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import { formatUserAnswers } from "../../src/agent/turn/tool-execution/question-answers.js";
import {
  parseUserQuestions,
  USER_ASK_SKIPPED,
  USER_ASK_TOOL_NAME,
  USER_ASK_UNAVAILABLE,
} from "../../src/tools/user-ask.js";
import type { ToolCall } from "../../src/types.js";

const question = {
  question: "Which database should store sessions?",
  header: "Storage backend choice",
  options: [
    { label: "Postgres (Recommended)", description: "Already used for users" },
    { label: "Redis", description: "Faster, needs a new service" },
  ],
};

const call = (args: ToolCall["args"]): ToolCall => ({ name: USER_ASK_TOOL_NAME, args });

const ports = (ask: UserQuestionPorts["ask"]) => {
  let releases = 0;
  return { ask, acquirePrompt: async () => () => { releases += 1; }, releases: () => releases };
};

describe("user.ask parsing", () => {
  it("normalizes questions, trims headers, removes control characters, and drops duplicate options", () => {
    const parsed = parseUserQuestions({
      questions: [{ ...question, options: [...question.options, "redis", "Line\u001b[31m\nbreak"], multiSelect: true }],
    }) as QuestionRequest;
    expect(parsed.questions[0]!.header).toBe("Storage backend ");
    expect(parsed.questions[0]!.options.map((option) => option.label)).toEqual([
      "Postgres (Recommended)",
      "Redis",
      "Line [31m break",
    ]);
    expect(parsed.questions[0]!.multiSelect).toBe(true);
  });

  it.each([
    [{}, "provide questions"],
    [{ questions: [question, question, question, question] }, "at most 3 questions"],
    [{ questions: [{ ...question, options: [] }] }, "question 1 needs 1 to 4 distinct options"],
    [{ questions: [{ ...question, options: ["A", "B", "C", "D", "E"] }] }, "question 1 needs 1 to 4 distinct options"],
    [{ questions: [{ options: question.options }] }, "question 1 needs question text"],
  ])("rejects invalid input %#", (args, message) => {
    expect(parseUserQuestions(args)).toContain(message);
  });

  it("formats selected options and typed answers in question order", async () => {
    const request = parseUserQuestions({ questions: [question, { ...question, question: "Anything else?" }] }) as QuestionRequest;
    const answers: QuestionAnswer[] = [{ selected: ["Redis"] }, { selected: [], custom: "Keep a TTL of one day" }];
    expect(await formatUserAnswers(request, answers)).toBe([
      "The user answered:",
      "1. Which database should store sessions?",
      "   → Redis",
      "2. Anything else?",
      '   → "Keep a TTL of one day"',
      "Treat these answers as decisions. When planning, record them under USER DECISIONS in the plan detail.",
    ].join("\n"));
  });
});

describe("user.ask execution", () => {
  it("returns the answers and releases the prompt lock", async () => {
    const port = ports(async () => [{ selected: ["Postgres (Recommended)"] }]);
    const result = await askUserQuestions(port, call({ questions: [question] }));
    expect(result.ok).toBe(true);
    expect(result.output).toContain("→ Postgres (Recommended)");
    expect(port.releases()).toBe(1);
  });

  it("reports when no interactive user is available", async () => {
    expect(await askUserQuestions(ports(undefined), call({ questions: [question] }))).toEqual({
      ok: false,
      output: USER_ASK_UNAVAILABLE,
    });
  });

  it("rejects invalid arguments without opening a prompt", async () => {
    let asked = false;
    const result = await askUserQuestions(ports(async () => {
      asked = true;
      return [];
    }), call({ questions: [] }));
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/^user\.ask failed: /);
    expect(asked).toBe(false);
  });

  it("permits follow-up questions after a skip and after multiple answers", async () => {
    const port = ports(async ({ questions }) => questions[0]?.question === "Skip?" ? undefined : [{ selected: ["Redis"] }]);
    const skipped = await askUserQuestions(port, call({ questions: [{ ...question, question: "Skip?" }] }));
    expect(skipped).toEqual({ ok: true, output: USER_ASK_SKIPPED });
    for (const prompt of ["Store?", "Cache?", "Archive?"]) {
      const result = await askUserQuestions(port, call({ questions: [{ ...question, question: prompt }] }));
      expect(result.ok).toBe(true);
      expect(result.output).toContain(prompt);
    }
    expect(port.releases()).toBe(4);
  });

  it("releases the lock on failure without disclosing exception details", async () => {
    const port = ports(async () => { throw new Error("private test fixture"); });
    const result = await askUserQuestions(port, call({ questions: [question] }));
    expect(result.ok).toBe(false);
    expect(result.output).not.toContain("private test fixture");
    expect(port.releases()).toBe(1);
  });

  it("is routed as a stable tool for every mode", () => {
    for (const mode of ["agent", "plan", "ask"] as const) {
      const routing = createToolRouting({
        mode,
        mcpPresent: false,
        subagents: false,
        toolCalling: "native",
        useCompactSystemPrompt: () => false,
      });
      expect(routing.routeToolNames("nvidia", "test-model")).toContain(USER_ASK_TOOL_NAME);
      const tools = routing.selectToolDefs(true, false, "nvidia", "test-model");
      const ask = tools?.find((tool) => tool.name === USER_ASK_TOOL_NAME);
      expect(ask?.parameters).toMatchObject({
        properties: { questions: { items: { properties: { options: { minItems: 1, maxItems: 4 } } } } },
      });
    }
  });
});

it("withdraws an aborted waiter without releasing someone else's prompt", async () => {
  const { acquire } = createPromptMutex();
  const release = await acquire();
  const controller = new AbortController();
  const ask = vi.fn(async () => undefined);
  const pending = askUserQuestions({ ask, acquirePrompt: acquire, signal: controller.signal }, call({ questions: [question] }));
  const next = askUserQuestions({ ask, acquirePrompt: acquire }, call({ questions: [question] }));
  controller.abort();
  await expect(pending).resolves.toEqual({ ok: true, output: USER_ASK_SKIPPED });
  expect(ask).not.toHaveBeenCalled();
  release();
  await expect(next).resolves.toEqual({ ok: true, output: USER_ASK_SKIPPED });
  expect(ask).toHaveBeenCalledOnce();
});

it("returns only the reference for masked input and no developer plan hints to hacker", async () => {
  const saved = vi.spyOn(credentials, "addCredentials").mockResolvedValue(["fixture-id"]);
  const masked = { question: "Select value", options: [{ label: "Secret", requiresInput: "secret" }] };
  const ask = async () => [{ selected: ["Secret"], inputs: [{ label: "Secret", value: "local-only-fixture" }] }];
  try {
    const result = await askUserQuestions({ ...ports(ask), identity: "hacker" }, call({ questions: [masked] }));
    expect(saved).toHaveBeenCalledOnce();
    expect(result.output).toContain("credentialId=fixture-id");
    expect(result.output).not.toMatch(/local-only-fixture|plan detail/);
  } finally {
    saved.mockRestore();
  }
});
