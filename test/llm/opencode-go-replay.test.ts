import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelCatalogFacts, resetReasoningKnowledge } from "../../src/llm/capabilities.js";
import { opencodeGoProvider } from "../../src/llm/opencode-go.js";
import { resetOpenCodeGoCatalogForTesting } from "../../src/llm/opencode-go-catalog.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import type { CompletionRequest } from "../../src/types.js";
import {
  auth,
  installFetch,
  request,
  sse,
  streamFor,
  streamModel,
  toolStreams,
} from "./opencode-go-fixtures.js";

beforeEach(() => {
  resetOpenCodeGoCatalogForTesting();
  clearModelCatalogFacts();
  resetReasoningKnowledge();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetOpenCodeGoCatalogForTesting();
  clearModelCatalogFacts();
  resetReasoningKnowledge();
});

describe("OpenCode Go tool calls", () => {
  it("parses native tool calls from every wire API", async () => {
    const streams = toolStreams();
    const calls = installFetch((url) => streamFor(url, streams));
    for (const model of ["glm-5.4", "gpt-6-luna", "claude-haiku-5-5", "gemini-4-argon"]) {
      const result = await streamModel(model);
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls?.[0]).toMatchObject({ name: "shell.exec", args: { command: "ls" } });
      expect(result.toolCalls?.[0]?.id).toBeTruthy();
    }
    expect(calls).toHaveLength(4);
  });

  it("replays encrypted responses reasoning items and call IDs on the next turn", async () => {
    const reasoningItem = {
      type: "reasoning",
      id: "rs_1",
      summary: [{ type: "summary_text", text: "think" }],
      encrypted_content: "cipher",
    };
    const callItem = {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "shell_exec",
      arguments: JSON.stringify({ command: "ls" }),
    };
    const messageItem = {
      type: "message",
      id: "m1",
      role: "assistant",
      content: [{ type: "output_text", text: "done" }],
    };
    let turn = 0;
    const calls = installFetch((url) => {
      if (url.includes("/responses")) {
        turn += 1;
        if (turn === 1) {
          return sse([
            `event: response.completed\ndata: ${JSON.stringify({
              type: "response.completed",
              response: {
                id: "resp_1",
                status: "completed",
                output: [reasoningItem, callItem],
                usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
              },
            })}\n\n`,
          ]);
        }
        return sse([
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_2",
              status: "completed",
              output: [messageItem],
              usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
            },
          })}\n\n`,
        ]);
      }
      return streamFor(url);
    });
    const first = await streamModel("gpt-6-luna");
    expect(first.toolCalls).toMatchObject([{ id: "call_1", name: "shell.exec" }]);
    const continuation: CompletionRequest = {
      ...request("gpt-6-luna"),
      messages: [
        ...request("gpt-6-luna").messages,
        {
          role: "assistant",
          content: "",
          toolCalls: first.toolCalls,
          responsesReplay: first.responsesReplay,
          reasoningArtifacts: first.reasoningArtifacts,
        },
        { role: "tool", toolCallId: "call_1", name: "shell.exec", content: "ok" },
      ],
    };
    await withSessionAffinity("sess-opencode-go-test", () =>
      opencodeGoProvider.withModelMetadata!("gpt-6-luna", auth, undefined, () =>
        opencodeGoProvider.stream!(continuation, auth, () => {}),
      ),
    );
    const second = calls[1]!;
    expect(JSON.stringify(second.body.input)).toContain('"encrypted_content":"cipher"');
    expect(JSON.stringify(second.body.input)).toContain('"call_id":"call_1"');
  });

  it("replays chat-completions reasoning_content on the next tool turn", async () => {
    let turn = 0;
    const calls = installFetch((url) => {
      if (url.includes("/chat/completions")) {
        turn += 1;
        if (turn === 1) {
          return sse([
            `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "think" } }] })}\n\n`,
            `data: ${JSON.stringify({
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "shell_exec", arguments: JSON.stringify({ command: "ls" }) },
                  }],
                },
              }],
            })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
            "data: [DONE]\n\n",
          ]);
        }
        return sse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "done" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
          "data: [DONE]\n\n",
        ]);
      }
      return streamFor(url);
    });
    const first = await streamModel("glm-5.4");
    expect(first.toolCalls).toHaveLength(1);
    expect(first.reasoningArtifacts?.length ?? 0).toBeGreaterThan(0);
    const continuation: CompletionRequest = {
      ...request("glm-5.4"),
      messages: [
        ...request("glm-5.4").messages,
        {
          role: "assistant",
          content: "",
          toolCalls: first.toolCalls,
          reasoningArtifacts: first.reasoningArtifacts,
        },
        { role: "tool", toolCallId: "call_1", name: "shell.exec", content: "ok" },
      ],
    };
    await withSessionAffinity("sess-opencode-go-test", () =>
      opencodeGoProvider.withModelMetadata!("glm-5.4", auth, undefined, () =>
        opencodeGoProvider.stream!(continuation, auth, () => {}),
      ),
    );
    const second = calls[1]!;
    const messages = second.body.messages as Array<Record<string, unknown>>;
    const assistant = messages.find((message) => Array.isArray(message.tool_calls));
    expect(assistant?.reasoning_content).toBe("think");
  });

  it("replays anthropic signed thinking blocks on the next tool turn", async () => {
    let turn = 0;
    const calls = installFetch((url) => {
      if (url.includes("/messages")) {
        turn += 1;
        if (turn === 1) {
          return sse([
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "think" } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_1" } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "shell_exec", input: {} } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: "ls" }) } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ]);
        }
        return sse([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ]);
      }
      return streamFor(url);
    });
    const first = await streamModel("claude-haiku-5-5");
    expect(first.toolCalls).toHaveLength(1);
    expect(first.reasoningArtifacts?.length ?? 0).toBeGreaterThan(0);
    const continuation: CompletionRequest = {
      ...request("claude-haiku-5-5"),
      messages: [
        ...request("claude-haiku-5-5").messages,
        {
          role: "assistant",
          content: "",
          toolCalls: first.toolCalls,
          reasoningArtifacts: first.reasoningArtifacts,
        },
        { role: "tool", toolCallId: first.toolCalls?.[0]?.id ?? "toolu_1", name: "shell.exec", content: "ok" },
      ],
    };
    await withSessionAffinity("sess-opencode-go-test", () =>
      opencodeGoProvider.withModelMetadata!("claude-haiku-5-5", auth, undefined, () =>
        opencodeGoProvider.stream!(continuation, auth, () => {}),
      ),
    );
    const second = calls[1]!;
    const messages = second.body.messages as Array<{ role: string; content: unknown }>;
    const assistant = messages.find((message) => message.role === "assistant");
    expect(JSON.stringify(assistant?.content)).toContain('"type":"thinking"');
    expect(JSON.stringify(assistant?.content)).toContain('"signature":"sig_1"');
  });

  it("caps anthropic cache breakpoints at four and caches the tool prefix", async () => {
    const calls = installFetch((url) => streamFor(url));
    const longSystem = "s".repeat(5_000);
    const messages = [
      { role: "system" as const, content: longSystem },
      { role: "user" as const, content: "one" },
      { role: "assistant" as const, content: "two" },
      { role: "user" as const, content: "three" },
      { role: "assistant" as const, content: "four" },
      { role: "user" as const, content: "five" },
    ];
    await streamModel("claude-haiku-5-5", { messages });
    const body = calls[0]!.body;
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    const breakpoints = (JSON.stringify(body).match(/"cache_control"/g) ?? []).length;
    expect(breakpoints).toBeLessThanOrEqual(4);
  });
});
