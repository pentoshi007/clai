import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearModelCatalogFacts,
  displayReasoningEfforts,
  modelSupportsThinking,
  resetReasoningKnowledge,
} from "../../src/llm/capabilities.js";
import { modelMaxOutputTokens, providerAdvertisedContextWindow } from "../../src/llm/context-windows.js";
import { opencodeGoProvider } from "../../src/llm/opencode-go.js";
import {
  listOpenCodeGoModels,
  resetOpenCodeGoCatalogForTesting,
} from "../../src/llm/opencode-go-catalog.js";
import { providerWireApi } from "../../src/llm/provider-profiles.js";
import { withSessionAffinity } from "../../src/llm/session-affinity.js";
import { reasoningOptionValues } from "../../src/ui-core/commands/pickers/search-reasoning.js";
import type { CompletionRequest } from "../../src/types.js";
import {
  ANTHROPIC,
  GOOGLE,
  OPENAI,
  auth,
  installFetch,
  request,
  streamFor,
  streamModel,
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

describe("OpenCode Go catalog", () => {
  it("lists only chat models from the server and drives wire API, efforts, and limits dynamically", async () => {
    installFetch((url) => streamFor(url));
    const models = await listOpenCodeGoModels(auth);
    expect(models).toContain("glm-5.4");
    expect(models).toContain("future-model");
    expect(models).not.toContain("text-embedding-3-small");
    expect(models).not.toContain("gemini-decision-1");

    expect(providerWireApi("opencode-go", "glm-5.4")).toBe("chat-completions");
    expect(providerWireApi("opencode-go", "gpt-6-luna")).toBe("responses");
    expect(providerWireApi("opencode-go", "claude-haiku-5-5")).toBe("anthropic-messages");
    expect(providerWireApi("opencode-go", "gemini-4-argon")).toBe("gemini-generate-content");
    expect(providerWireApi("opencode-go", "future-model")).toBe("responses");

    expect(displayReasoningEfforts("opencode-go", "glm-5.4")).toEqual(["low", "high", "max"]);
    expect(displayReasoningEfforts("opencode-go", "future-model")).toEqual(["low", "medium", "high"]);
    expect(modelSupportsThinking("opencode-go", "minimax-m3")).toBe(true);
    expect(providerAdvertisedContextWindow("opencode-go", "future-model")).toBe(777_777);
    expect(modelMaxOutputTokens("opencode-go", "future-model")).toBe(55_555);

    expect(reasoningOptionValues("opencode-go", "glm-5.4")).toEqual(["off", "low", "high", "max"]);
    expect(reasoningOptionValues("opencode-go", "minimax-m3")).toEqual(["off", "on"]);
    expect(reasoningOptionValues("opencode-go", "qwen3.7-plus")).toEqual(["off", "high", "max"]);
    expect(reasoningOptionValues("opencode-go", "future-model")).toEqual(["off", "low", "medium", "high"]);
  });

  it("uses a stable session header per conversation and separates auxiliary and subagent sessions", async () => {
    const calls = installFetch((url) => streamFor(url));
    await streamModel("glm-5.4");
    await streamModel("glm-5.4");
    const main = calls.map((call) => call.headers["x-opencode-session"]);
    expect(main[0]).toMatch(/^ses_[0-9a-f]{64}$/);
    expect(main[1]).toBe(main[0]);
    expect(calls[0]?.headers["user-agent"]).toMatch(/^clai\//);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${auth.apiKey}`);

    await withSessionAffinity("sess-opencode-go-test:auxiliary", () =>
      opencodeGoProvider.withModelMetadata!("glm-5.4", auth, undefined, () =>
        opencodeGoProvider.stream!(request("glm-5.4"), auth, () => {}),
      ),
    );
    await withSessionAffinity("sess-opencode-go-test:subagent:worker-1", () =>
      opencodeGoProvider.withModelMetadata!("glm-5.4", auth, undefined, () =>
        opencodeGoProvider.stream!(request("glm-5.4"), auth, () => {}),
      ),
    );
    const sessions = calls.map((call) => call.headers["x-opencode-session"]);
    expect(new Set(sessions).size).toBe(3);
  });
});

describe("OpenCode Go wire APIs", () => {
  it("streams chat-completions models with reasoning_effort, tools, images, and usage", async () => {
    const calls = installFetch((url) => streamFor(url));
    const result = await streamModel("glm-5.4");
    expect(result.text).toBe("hi");
    expect(result.api).toBe("chat-completions");
    const call = calls[0]!;
    expect(call.url).toBe(`${OPENAI}/chat/completions`);
    expect(call.body).toMatchObject({
      model: "glm-5.4",
      stream: true,
      reasoning_effort: "high",
      stream_options: { include_usage: true },
    });
    expect(call.body.max_tokens).toBeGreaterThanOrEqual(16_000);
    expect(call.body.tools).toBeDefined();
    expect(JSON.stringify(call.body.messages)).toContain("image_url");
  });

  it("streams responses models with developer system input, encrypted reasoning, and prompt cache key", async () => {
    const calls = installFetch((url) => streamFor(url));
    const result = await streamModel("gpt-6-luna");
    expect(result.text).toBe("hi");
    expect(result.api).toBe("responses");
    const call = calls[0]!;
    expect(call.url).toBe(`${OPENAI}/responses`);
    expect(call.body).toMatchObject({
      model: "gpt-6-luna",
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort: "high", summary: "auto" },
      stream: true,
    });
    expect(call.body.prompt_cache_key).toMatch(/^clai-/);
    expect(call.body.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "developer" }),
        expect.objectContaining({ role: "user" }),
      ]),
    );
    expect(JSON.stringify(call.body.input)).toContain("input_image");
    expect(call.body.tools).toBeDefined();
  });

  it("streams anthropic models with adaptive thinking, output_config effort, cache control, tools, and images", async () => {
    const calls = installFetch((url) => streamFor(url));
    const result = await streamModel("claude-haiku-5-5");
    expect(result.text).toBe("hi");
    expect(result.api).toBe("anthropic-messages");
    const call = calls[0]!;
    expect(call.url).toBe(`${ANTHROPIC}/messages`);
    expect(call.headers["anthropic-version"]).toBe("2023-06-01");
    expect(call.headers.authorization).toBe(`Bearer ${auth.apiKey}`);
    expect(call.body).toMatchObject({
      model: "claude-haiku-5-5",
      stream: true,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
    });
    expect(call.body.temperature).toBeUndefined();
    expect(call.body.tools).toBeDefined();
    expect(JSON.stringify(call.body.messages)).toContain("cache_control");
    expect(JSON.stringify(call.body.messages)).toContain('"type":"image"');
  });

  it("maps anthropic toggle and budget models to the right thinking payloads", async () => {
    const calls = installFetch((url) => streamFor(url));
    await streamModel("minimax-m3");
    expect(calls[0]?.body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(calls[0]?.body.output_config).toBeUndefined();

    await streamModel("qwen3.7-plus");
    expect(calls[1]?.body.thinking).toEqual({ type: "enabled", budget_tokens: 16_384 });
    expect(calls[1]?.body.max_tokens).toBe(17_408);

    await streamModel("qwen3.7-plus", { thinking: { enabled: false, effort: "medium" } });
    expect(calls[2]?.body.thinking).toEqual({ type: "disabled" });
  });

  it("streams gemini models with bearer auth, no key query, thinking level, tools, and images", async () => {
    const calls = installFetch((url) => streamFor(url));
    const result = await streamModel("gemini-4-argon");
    expect(result.text).toBe("hi");
    expect(result.api).toBe("gemini-generate-content");
    const call = calls[0]!;
    expect(call.url).toBe(`${GOOGLE}/models/gemini-4-argon:streamGenerateContent?alt=sse`);
    expect(call.url).not.toContain("key=");
    expect(call.headers.authorization).toBe(`Bearer ${auth.apiKey}`);
    expect(call.body).toMatchObject({
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: "high" } },
    });
    expect(call.body.tools).toBeDefined();
    expect(JSON.stringify(call.body.contents)).toContain("inlineData");
    expect(call.body.systemInstruction).toBeDefined();
  });

  it("uses compatible responses settings for SubQ Savant models", async () => {
    const calls = installFetch((url) => streamFor(url));
    await streamModel("subq-savant-1.4");
    const call = calls[0]!;
    expect(call.url).toBe(`${OPENAI}/responses`);
    expect(call.body.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(call.body.temperature).toBeUndefined();
    expect(call.body.parallel_tool_calls).toBeUndefined();
    expect(call.body.instructions).toBe("sys");
  });

  it("routes a newly added catalog model to its recommended wire API", async () => {
    const calls = installFetch((url) => streamFor(url));
    const result = await streamModel("future-model", { thinking: { enabled: true, effort: "medium" } });
    expect(result.api).toBe("responses");
    expect(calls[0]?.url).toBe(`${OPENAI}/responses`);
    expect(calls[0]?.body.reasoning).toEqual({ effort: "medium", summary: "auto" });
  });
});

describe("OpenCode Go non-streaming", () => {
  it("completes every wire API without streaming", async () => {
    const calls = installFetch((url) => {
      if (url.includes("/chat/completions")) {
        return Response.json({
          choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        });
      }
      if (url.includes("/responses")) {
        return Response.json({
          id: "resp_1",
          status: "completed",
          output: [
            { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
          ],
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        });
      }
      if (url.includes("/messages")) {
        return Response.json({
          content: [{ type: "text", text: "hi" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 2 },
        });
      }
      if (url.includes(":generateContent")) {
        return Response.json({
          candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
        });
      }
      throw new Error(`unexpected URL ${url}`);
    });
    for (const model of ["glm-5.4", "gpt-6-luna", "claude-haiku-5-5", "gemini-4-argon"]) {
      const result = await withSessionAffinity("sess-opencode-go-test", () =>
        opencodeGoProvider.withModelMetadata!(model, auth, undefined, () =>
          opencodeGoProvider.complete!(request(model) as CompletionRequest, auth),
        ),
      );
      expect(result.text).toBe("hi");
      expect(result.provider).toBe("opencode-go");
    }
    expect(calls).toHaveLength(4);
  });
});
