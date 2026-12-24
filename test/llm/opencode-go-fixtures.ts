import { vi } from "vitest";
import { opencodeGoProvider } from "../../src/llm/opencode-go.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import type { CompletionRequest, ToolDefinition } from "../../src/types.js";

export const auth = { apiKey: "oc_sk_fixture_key_123" };

export const tools: ToolDefinition[] = [
  {
    name: "shell.exec",
    wireName: "shell_exec",
    description: "Run a shell command",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

export const OPENAI = "https://opencode.ai/inference/go/openai/v1";
export const ANTHROPIC = "https://opencode.ai/inference/go/anthropic/v1";
export const GOOGLE = "https://opencode.ai/inference/go/google/v1beta";

function entry(
  id: string,
  api: Record<string, unknown>,
  options: {
    recommended?: string;
    reasoning?: Record<string, unknown>;
    context?: number;
    output?: number;
    temperature?: boolean;
    topP?: boolean;
    vision?: boolean;
    type?: string;
    sdk?: string;
  } = {},
) {
  return {
    id,
    object: "model",
    type: options.type ?? "chat",
    name: id,
    modalities: {
      input: options.vision === false ? ["text"] : ["text", "image/png", "image/jpeg"],
      output: ["text"],
    },
    capabilities: {
      tools: { supported: true, choice: ["auto", "none", "required", "tool"] },
      reasoning: options.reasoning ?? { supported: false },
      temperature: options.temperature ?? true,
      top_p: options.topP ?? true,
    },
    limit: { context: options.context ?? 1_000_000, output: options.output ?? 131_072 },
    api: Object.fromEntries(
      Object.entries(api).map(([name, baseUrl]) => [
        name,
        {
          base_url: baseUrl,
          sdk: {
            aisdk: "@ai-sdk/openai",
            opencodeai: options.sdk ?? "@opencode/ai/providers/openai-compatible",
          },
        },
      ]),
    ),
    recommended_api: options.recommended,
  };
}

export function catalogPayload() {
  return {
    object: "list",
    data: [
      entry("glm-5.4", { "chat-completions": OPENAI }, {
        recommended: "chat-completions",
        reasoning: { supported: true, effort: ["low", "high", "max"] },
      }),
      entry("gpt-6-luna", { responses: OPENAI }, {
        recommended: "responses",
        sdk: "@opencode/ai/providers/openai/responses",
        reasoning: { supported: true, effort: ["none", "low", "medium", "high", "xhigh", "max"] },
        context: 1_050_000,
        output: 128_000,
      }),
      entry("claude-haiku-5-5", { messages: ANTHROPIC }, {
        recommended: "messages",
        sdk: "@opencode/ai/providers/anthropic",
        reasoning: {
          supported: true,
          default: { type: "effort", value: "medium" },
          toggle: true,
          effort: ["low", "medium", "high", "xhigh", "max"],
        },
        temperature: false,
        topP: false,
      }),
      entry("minimax-m3", { messages: ANTHROPIC }, {
        recommended: "messages",
        sdk: "@opencode/ai/providers/anthropic",
        reasoning: { supported: true, toggle: true },
      }),
      entry("qwen3.7-plus", { messages: ANTHROPIC }, {
        recommended: "messages",
        sdk: "@opencode/ai/providers/anthropic",
        reasoning: { supported: true, toggle: true, budget: { max: 262_144 } },
        output: 65_536,
      }),
      entry("gemini-4-argon", {
        "generate-content": GOOGLE,
        interactions: GOOGLE,
      }, {
        recommended: "interactions",
        sdk: "@opencode/ai/providers/google",
        reasoning: { supported: true, effort: ["low", "medium", "high"] },
        temperature: false,
        topP: false,
      }),
      entry("subq-savant-1.4", { responses: OPENAI }, {
        recommended: "responses",
        sdk: "@opencode/ai/providers/openai-compatible/responses",
        reasoning: { supported: true, default: { type: "effort", value: "high" }, effort: ["low", "high", "max"] },
        temperature: false,
        topP: true,
      }),
      entry("future-model", { responses: OPENAI }, {
        recommended: "responses",
        sdk: "@opencode/ai/providers/openai/responses",
        reasoning: { supported: true, effort: ["low", "medium", "high"] },
        context: 777_777,
        output: 55_555,
      }),
      entry("text-embedding-3-small", { embeddings: OPENAI }, { type: "embedding" }),
      entry("gemini-decision-1", { systemone: "https://opencode.ai/inference/go/systemone/v1" }, { type: "decision" }),
    ],
  };
}

export function sse(events: readonly string[]): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(events.join("")));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

export function textStreams() {
  return {
    chat: () =>
      sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
        "data: [DONE]\n\n",
      ]),
    responses: () =>
      sse([
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_1",
            status: "completed",
            output: [
              { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
            ],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          },
        })}\n\n`,
      ]),
    anthropic: () =>
      sse([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ]),
    gemini: () =>
      sse([
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
        })}\n\n`,
      ]),
  };
}

export function toolStreams() {
  const call = { command: "ls" };
  return {
    chat: () =>
      sse([
        `data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "shell_exec", arguments: JSON.stringify(call) },
              }],
            },
          }],
        })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
        "data: [DONE]\n\n",
      ]),
    responses: () =>
      sse([
        `event: response.output_item.added\ndata: ${JSON.stringify({
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "shell_exec", arguments: "" },
        })}\n\n`,
        `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
          type: "response.function_call_arguments.delta",
          item_id: "fc_1",
          delta: JSON.stringify(call),
        })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "shell_exec", arguments: JSON.stringify(call) },
        })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
        })}\n\n`,
      ]),
    anthropic: () =>
      sse([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_1", name: "shell_exec", input: {} },
        })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(call) },
        })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ]),
    gemini: () =>
      sse([
        `data: ${JSON.stringify({
          candidates: [{
            content: { parts: [{ functionCall: { name: "shell_exec", args: call, id: "call_1" } }] },
            finishReason: "STOP",
          }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
        })}\n\n`,
      ]),
  };
}

export interface CapturedCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export function installFetch(handler: (url: string, init: RequestInit | undefined) => Response) {
  const calls: CapturedCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const value = String(url);
      if (value.endsWith("/v1/models")) {
        return Response.json(catalogPayload());
      }
      calls.push({
        url: value,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return handler(value, init);
    }),
  );
  return calls;
}

export function streamFor(url: string, streams = textStreams()): Response {
  if (url.includes("/chat/completions")) return streams.chat();
  if (url.includes("/responses")) return streams.responses();
  if (url.includes("/messages")) return streams.anthropic();
  if (url.includes(":streamGenerateContent")) return streams.gemini();
  throw new Error(`unexpected URL ${url}`);
}

export function request(model: string, overrides: Partial<CompletionRequest> = {}): CompletionRequest {
  return {
    model,
    messages: [
      { role: "system", content: "sys" },
      {
        role: "user",
        content: "hello",
        images: [{ mediaType: "image/png", dataBase64: "iVBORw0KGgo=" }],
      },
    ],
    tools,
    toolChoice: "auto",
    thinking: { enabled: true, effort: "high" },
    ...overrides,
  };
}

export async function streamModel(model: string, overrides: Partial<CompletionRequest> = {}) {
  return withSessionAffinity("sess-opencode-go-test", () =>
    opencodeGoProvider.withModelMetadata!(model, auth, undefined, () =>
      opencodeGoProvider.stream!(request(model, overrides), auth, () => {}),
    ),
  );
}
