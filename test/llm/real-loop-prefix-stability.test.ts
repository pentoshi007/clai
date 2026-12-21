import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { TurnOutcomeStatus } from "../../src/agent/turn-outcome.js";
import { runAgentTurn } from "../../src/agent/runner.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { updateConfig } from "../../src/store/config.js";
import { setProviderSecret } from "../../src/store/keys.js";
import type { ChatMessage, ProviderId } from "../../src/types.js";
import { buildWireResponse } from "../conformance/wire-fixtures.js";

vi.mock("../../src/commands/providers.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/commands/providers.js")>()),
  ensureProviderConfigured: async () => undefined,
}));

interface WireRequest {
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
  readonly tools: string;
  readonly messages: readonly string[];
}

type Step = { readonly tool: string; readonly args: Readonly<Record<string, unknown>>; readonly content?: string } | { readonly text: string };

const TURNS: ReadonlyArray<{ readonly prompt: string; readonly steps: readonly Step[] }> = [
  {
    prompt: "Review the repository package.json and tell me the package name and version.",
    steps: [
      { tool: "fs.read", args: { path: "package.json" } },
      { tool: "fs.read", args: { path: "src" } },
      { text: "The package is @pentoshi/clai." },
    ],
  },
  {
    prompt: "Now look at the tsconfig and summarize the compiler options.",
    steps: [
      { tool: "fs.read", args: { path: "tsconfig.json" } },
      { text: "Strict mode with NodeNext modules." },
    ],
  },
  {
    prompt: "Thanks. One more check: what is in the test directory?",
    steps: [
      { tool: "fs.read", args: { path: "test" } },
      { tool: "fs.read", args: { path: "vitest.config.ts" } },
      { text: "The test directory holds the vitest suites." },
    ],
  },
];

const ROUTES: ReadonlyArray<readonly [ProviderId, string]> = [
  ["free", "cat-jam-free"],
  ["free", "free-1/unlisted-next-generation-free"],
  ["tokenrouter", "unlisted-next-generation"],
  ["cline", "cline-free/deepseek-v4.1-flash"],
  ["cline", "anthropic/claude-sonnet-4.6"],
  ["cline", "qwen/qwen3-coder"],
  ["tokenharbor", "kimi-k3"],
  ["openrouter", "deepseek/deepseek-chat"],
  ["deepseek", "deepseek-chat"],
  ["openai", "gpt-5.4-mini"],
  ["fireworks", "accounts/fireworks/models/kimi-k2p6"],
  ["tokenrouter", "moonshotai/kimi-k3"],
  ["merge-gateway", "openai/gpt-5.2"],
  ["river", "deepseek-ai/DeepSeek-V4.1-Flash-1017"],
  ["explabs", "deepseek-v4.1-flash-1017"],
];

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function streamResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function wireToolName(body: Record<string, unknown>, canonical: string): string {
  const pattern = new RegExp(`^${canonical.replace(/\./g, "[._]")}$`);
  const tools = (body.tools as Array<{ name?: string; function?: { name?: string } }> | undefined) ?? [];
  return tools.map((tool) => tool.function?.name ?? tool.name ?? "").find((name) => pattern.test(name)) ?? canonical.replace(/\./g, "_");
}

function promptItems(body: Record<string, unknown>): string[] {
  if (Array.isArray(body.messages)) return body.messages.map((message) => JSON.stringify(message));
  const input = Array.isArray(body.input) ? body.input : [];
  return [JSON.stringify(body.instructions ?? null), ...input.map((item) => JSON.stringify(item))];
}

function reply(step: Step, round: number, reasoning: boolean, body: Record<string, unknown>): Response {
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 0 } };
  const thinking = reasoning
    ? [sse({ id: "r", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", reasoning: `Thinking through round ${round}.` }, finish_reason: null }] })]
    : [];
  if ("text" in step) {
    return streamResponse([
      ...thinking,
      sse({ id: "t", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }] }),
      sse({ id: "t", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }),
      "data: [DONE]\n\n",
    ]);
  }
  const call = { index: 0, id: `call_${round}`, type: "function", function: { name: wireToolName(body, step.tool), arguments: JSON.stringify(step.args) } };
  return streamResponse([
    ...thinking,
    sse({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: step.content ?? "", tool_calls: [call] }, finish_reason: null }] }),
    sse({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage }),
    "data: [DONE]\n\n",
  ]);
}

function isPreflight(headers: Record<string, string>, body: Record<string, unknown>): boolean {
  if (headers["x-clai-session"]?.startsWith("preflight-")) return true;
  const messages = body.messages;
  return Array.isArray(messages) && messages.length === 1 && messages[0]?.role === "user" && messages[0]?.content === "Reply with exactly: ok";
}

function lowercaseHeaders(raw: HeadersInit | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (raw instanceof Headers) raw.forEach((value, key) => (headers[key.toLowerCase()] = value));
  else for (const [key, value] of Object.entries((raw ?? {}) as Record<string, string>)) headers[key.toLowerCase()] = String(value);
  return headers;
}

async function runSession(provider: ProviderId, model: string, reasoning: boolean, steer = false): Promise<{ sessionId: string; requests: WireRequest[]; statuses: TurnOutcomeStatus[] }> {
  const requests: WireRequest[] = [];
  const statuses: TurnOutcomeStatus[] = [];
  let turn = 0;
  let round = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String((input as { url?: string }).url ?? input);
      const responsesWire = /\/responses(?:\?|$)/.test(url);
      if (!responsesWire && !url.includes("/chat/completions")) {
        return new Response(JSON.stringify({ data: [], models: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const headers = lowercaseHeaders(init?.headers);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (isPreflight(headers, body)) {
        return buildWireResponse(responsesWire ? "meta_responses" : "chat_completions", body.stream === true ? "stream" : "complete", "answer", model);
      }
      const steps = TURNS[turn]!.steps;
      const step = steps[Math.min(round, steps.length - 1)]!;
      round += 1;
      if (steer && turn === 1 && round === 1) controller.abort("steer");
      requests.push({
        headers,
        body,
        tools: JSON.stringify(body.tools ?? []),
        messages: promptItems(body),
      });
      if (responsesWire) return buildWireResponse("meta_responses", "stream", "tool" in step ? "tools" : "answer", model);
      return reply(step, round, reasoning, body);
    }),
  );
  const sessionId = `prefix-guard-${provider}-${model}`;
  const session = createSessionPolicy(sessionId);
  let history: ChatMessage[] = [];
  let controller = new AbortController();
  for (const [index, { prompt }] of TURNS.entries()) {
    turn = index;
    round = 0;
    controller = new AbortController();
    const outcome = await runAgentTurn(prompt, {
      signal: controller.signal,
      provider,
      model,
      history,
      session,
      maxSteps: 6,
      toolCalling: "native",
      autoConfirm: true,
      ...(reasoning ? { thinking: { enabled: true, effort: "medium" as const } } : {}),
      onMessages: (messages) => {
        history = messages;
      },
    });
    statuses.push(outcome.status);
  }
  return { sessionId, requests, statuses };
}

function firstDivergence(previous: WireRequest, next: WireRequest): string {
  if (previous.tools !== next.tools) return "tools";
  const shared = Math.min(previous.messages.length, next.messages.length);
  for (let index = 0; index < previous.messages.length; index += 1) {
    if (index >= shared) return `message ${index} missing`;
    if (previous.messages[index] !== next.messages[index]) return `message ${index}`;
  }
  return "none";
}

function affinityValues(requests: readonly WireRequest[], read: (request: WireRequest) => unknown): Set<unknown> {
  return new Set(requests.map(read).filter((value) => value !== undefined));
}

beforeAll(async () => {
  updateConfig({ disableKeychain: true });
  for (const [provider] of ROUTES) await setProviderSecret(provider, provider === "river" ? "rv_prefix_guard" : "workos:prefix-guard-credential");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const greeting = "Hey! What can I help you with?";
const greetingReplies: Record<string, Step> = {
  "plain answer without turn.end": { text: greeting },
  "text alongside turn.end": { content: greeting, tool: "turn.end", args: { reason: "answered" } },
  "answer in turn.end": { tool: "turn.end", args: { reason: "answered", answer: greeting } },
};

it.each(Object.entries(greetingReplies))("checks only undeclared River greetings: %s", async (label, step) => {
  const bodies: Record<string, unknown>[] = [];
  const displayed: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!String(url).includes("/chat/completions")) return Response.json({ data: [] });
    const body: Record<string, unknown> = JSON.parse(String(init?.body));
    bodies.push(body);
    const response = bodies.length === 1 ? step : { tool: "turn.end", args: { reason: "answered" } };
    return reply(response, bodies.length, false, body);
  });
  const result = await runAgentTurn("hi", {
    provider: "river", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", toolCalling: "native",
    session: createSessionPolicy(`river-greeting-${label}`), maxSteps: 4,
    onEvent(event) { if (event.type === "assistant-message" && event.text) displayed.push(event.text); },
  });
  expect(result.answer).toBe(greeting);
  expect(displayed).toEqual([greeting]);
  expect(bodies).toHaveLength("text" in step ? 2 : 1);
  expect(JSON.stringify(bodies[0]!.tools)).toContain(wireToolName(bodies[0]!, "turn.end"));
  expect(promptItems(bodies[0]!).slice(1).join("\n")).toMatch(/TURN BOUNDARY: .*turn\.end.*same response/);
  if ("text" in step) {
    const first = promptItems(bodies[0]!);
    expect(promptItems(bodies[1]!).slice(0, first.length)).toEqual(first);
    expect(bodies[1]!.tools).toEqual(bodies[0]!.tools);
    expect(promptItems(bodies[1]!).at(-1)).toContain("TURN END CHECK:");
  }
});

it("keeps the one-response contract near the user across long history without changing previous wire bytes", async () => {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!String(url).includes("/chat/completions")) return Response.json({ data: [] });
    const body: Record<string, unknown> = JSON.parse(String(init?.body));
    bodies.push(body);
    return reply({ tool: "turn.end", args: { reason: "answered", answer: greeting } }, bodies.length, false, body);
  });
  let history: ChatMessage[] = [{ role: "user", content: "Previous task" }, { role: "assistant", content: " detail".repeat(12_000) }];
  const session = createSessionPolicy("river-long-greeting");
  for (const prompt of ["hi", "hello again"]) {
    const result = await runAgentTurn(prompt, {
      provider: "river", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", toolCalling: "native", session, history,
      onMessages: messages => { history = messages; },
    });
    expect(result.turnEndReason).toBe("answered");
  }
  expect(bodies).toHaveLength(2);
  const first = promptItems(bodies[0]!);
  expect(first.join("").length).toBeGreaterThan(84_000);
  const latest = first.findIndex(item => item.includes('"content":"hi"'));
  expect(latest).toBeGreaterThan(0);
  expect(first.slice(latest + 1).join("")).toContain("TURN BOUNDARY:");
  expect(promptItems(bodies[1]!).slice(0, first.length)).toEqual(first);
  expect(bodies[1]!.tools).toEqual(bodies[0]!.tools);
  expect(bodies[1]!.tool_choice).toEqual(bodies[0]!.tool_choice);
  expect(JSON.stringify(bodies)).not.toContain("TURN END CHECK:");
});

describe.each(ROUTES)("%s keeps its wire prefix across rounds and turns", (provider, model) => {
  it.each([false, true])(
    "extends the previous request byte for byte (reasoning replay %s)",
    async (reasoning) => {
      const { requests } = await runSession(provider, model, reasoning);
      expect(requests.length).toBeGreaterThanOrEqual(7);
      for (let index = 1; index < requests.length; index += 1) {
        expect(firstDivergence(requests[index - 1]!, requests[index]!)).toBe("none");
      }
    },
    60_000,
  );

  it("keeps the prefix when a follow-up prompt steers an in-flight turn", async () => {
    const { requests, statuses } = await runSession(provider, model, true, true);
    expect(statuses[1]).toBe("aborted");
    expect(requests.length).toBeGreaterThanOrEqual(6);
    for (let index = 1; index < requests.length; index += 1) {
      expect(firstDivergence(requests[index - 1]!, requests[index]!)).toBe("none");
    }
  }, 60_000);

  it("sends one stable cache affinity for the whole session", async () => {
    const { requests } = await runSession(provider, model, false);
    for (const read of [
      (request: WireRequest) => request.headers["x-task-id"],
      (request: WireRequest) => request.body.session_id,
      (request: WireRequest) => request.body.prompt_cache_key,
      (request: WireRequest) => request.body.prompt_cache_isolation_key,
    ]) {
      expect(affinityValues(requests, read).size).toBeLessThanOrEqual(1);
    }
  }, 60_000);
});

describe("cline cache affinity", () => {
  it("addresses every request to the session through the task header and a derived session key", async () => {
    const { sessionId, requests } = await runSession("cline", "cline-free/deepseek-v4.1-flash", false);
    expect(new Set(requests.map((request) => request.headers["x-task-id"]))).toEqual(new Set([sessionId]));
    const keys = new Set(requests.map((request) => request.body.session_id));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toMatch(/^clai-[0-9a-f]{40}$/);
  }, 60_000);
});
