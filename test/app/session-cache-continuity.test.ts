import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCurrentAgentPort } from "../../src/app/adapters/current-agent-adapter.js";
import { SessionController } from "../../src/app/controllers/session-controller.js";
import { buildChatBody } from "../../src/llm/http.js";
import { buildResponsesBody } from "../../src/llm/responses-request.js";
import { buildKiroRequestBody, resolveKiroModel } from "../../src/llm/kiro.js";
import { META_STREAM_TERMINAL } from "../../src/llm/stream-terminal.js";
import { currentSessionAffinity } from "../../src/llm/session-affinity.js";
import { successfulRequestSnapshot } from "../../src/llm/routing/attempt-request.js";
import { accountAssembledRequest } from "../../src/agent/request-accounting.js";
import type { StreamWithProviderOptions } from "../../src/llm/router.js";
import { getConfig, updateConfig } from "../../src/store/config.js";
import type { CompletionRequest, ProviderId } from "../../src/types.js";
import { declaredAnswer } from "../helpers/declared-answer.js";

const stream = vi.fn();
const complete = vi.fn();

vi.mock("../../src/llm/router.js", async (importActual) => ({
  ...await importActual<typeof import("../../src/llm/router.js")>(),
  streamWithProvider: (...args: unknown[]) => stream(...args),
  completeWithProvider: (...args: unknown[]) => complete(...args),
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => {} }));
vi.mock("../../src/llm/catalog-prefetch.js", () => ({ prefetchProviderCatalog: async () => {} }));

const summary = "## Work completed\n- Reviewed the supplied evidence and explained the findings.\n\n## Remaining work\n- No outstanding questions.";
const originalThinking = getConfig().thinking;
const originalToolCalling = getConfig().toolCalling;
let cwd: string;
let directory: string;
let session: SessionController | undefined;

beforeEach(async () => {
  cwd = process.cwd();
  directory = await mkdtemp(join(tmpdir(), "clai-cache-continuity-"));
  process.chdir(directory);
  updateConfig({ thinking: { enabled: true, effort: "high" } });
  stream.mockReset();
  complete.mockReset();
});

afterEach(async () => {
  session?.dispose();
  session = undefined;
  updateConfig({ thinking: originalThinking, toolCalling: originalToolCalling });
  process.chdir(cwd);
  await rm(directory, { recursive: true, force: true });
});

type WireDialect = "chat" | "responses" | "kiro";

function kiroWire(request: CompletionRequest): unknown[] {
  const route = resolveKiroModel(request.model!);
  const body = buildKiroRequestBody(
    request,
    { accessToken: "fixture", authMethod: "social" },
    route.upstream,
    route.agentic,
    route.thinking,
  );
  const state = body.conversationState as {
    history: unknown[];
    currentMessage: { userInputMessage: { userInputMessageContext: Record<string, unknown> } };
  };
  const current = structuredClone(state.currentMessage);
  delete current.userInputMessage.userInputMessageContext.tools;
  return [...state.history, current];
}

function wire(request: CompletionRequest, dialect: WireDialect): unknown[] {
  if (dialect === "kiro") return kiroWire(request);
  const options = {
    model: request.model!,
    messages: request.messages,
    stream: true,
    tools: request.tools,
    toolChoice: request.toolChoice,
    parallelToolCalls: request.parallelToolCalls,
    reasoning: request.thinking,
  };
  const body = JSON.parse(dialect === "chat"
    ? buildChatBody({ ...options, providerId: request.provider })
    : buildResponsesBody({
        providerId: request.provider!,
        baseUrl: "https://example.invalid/v1",
        displayName: "Cache continuity fixture",
        artifactDialect: "openai-compatible",
        terminalPolicy: META_STREAM_TERMINAL,
        buildHeaders: () => ({}),
        reasoningPayload: () => undefined,
        bodyExtras: () => ({}),
      }, options));
  return body.input ?? body.messages;
}

describe("production session cache continuity", () => {
  it.each<[ProviderId, string, WireDialect]>([
    ["explabs", "gpt-5.6-luna", "chat"],
    ["explabs", "gpt-5.6-luna", "responses"],
    ["openai", "gpt-5", "responses"],
  ])("keeps %s %s %s tools, settings and rendered prefixes unchanged across single/multi reads and compaction", async (provider, model, dialect) => {
    const paths = [join(directory, "one.ts"), join(directory, "two.ts")];
    await Promise.all(paths.map((path, index) => writeFile(path, `export const value = ${index};\n`)));
    const requests: CompletionRequest[] = [];
    const affinities: Array<string | undefined> = [];
    stream.mockImplementation(async (request: CompletionRequest, onToken: (text: string) => void, options?: StreamWithProviderOptions) => {
      requests.push(successfulRequestSnapshot(provider, model, request));
      affinities.push(currentSessionAffinity());
      options?.onSuccessfulRequest?.(successfulRequestSnapshot(provider, model, request));
      if (requests.length <= 2) {
        const args = requests.length === 1
          ? { path: paths[0], offset: 1, limit: 1 }
          : { files: [{ path: paths[0], pattern: "export" }, { path: paths[1], startLine: 1, endLine: 1 }] };
        return { provider, model, text: "", finishReason: "tool_calls", toolCalls: [{ id: `read-${requests.length}`, name: "fs.read", args }] };
      }
      return declaredAnswer(request, summary, onToken);
    });
    complete.mockImplementation(async (request: CompletionRequest) => {
      requests.push({ ...successfulRequestSnapshot(provider, model, request), purpose: request.purpose });
      affinities.push(currentSessionAffinity());
      return { provider, model, text: summary, finishReason: "stop" };
    });
    session = new SessionController({
      agent: createCurrentAgentPort(), mode: "ask", provider, model, sessionId: `read-cache-${provider}-${dialect}`,
      emit: () => {}, noHistory: true,
      persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
    });
    session.setContextLimitTokens(1_000_000);
    expect((await session.submit(`Read these two files and explain them. This is research only.\n${"Relevant request evidence. ".repeat(2000)}`)).status).toBe("completed");
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[2]!.messages)).toContain("# fs.read file=2/2");
    expect((await session.compact(undefined, 2, undefined, { persist: false })).summarized).toBe(true);
    expect(requests).toHaveLength(4);
    expect(requests[3]!.purpose).toBe("compaction");
    for (let index = 1; index < requests.length; index += 1) {
      const previous = requests[index - 1]!;
      const next = requests[index]!;
      const prefix = wire(previous, dialect);
      expect(wire(next, dialect).slice(0, prefix.length)).toEqual(prefix);
      expect(next.tools).toEqual(previous.tools);
      expect(next.thinking).toEqual(previous.thinking);
      expect(next.toolChoice).toEqual(previous.toolChoice);
      expect(next.parallelToolCalls).toEqual(previous.parallelToolCalls);
    }
    expect(new Set(affinities)).toEqual(new Set([`read-cache-${provider}-${dialect}`]));
  }, 30_000);

  it.each<[ProviderId, string, WireDialect, "manual" | "automatic"]>([
    ["kiro", "claude-opus-5.5-thinking", "kiro", "manual"],
    ["kiro", "claude-sonnet-4.5-thinking", "kiro", "automatic"],
    ["kiro", "gpt-5.6-sol-thinking-agentic", "kiro", "automatic"],
    ["explabs", "gpt-5.6-luna", "chat", "manual"],
    ["explabs", "gpt-5.6-luna", "responses", "manual"],
    ["openai", "gpt-5", "responses", "manual"],
    ["explabs", "gpt-5.6-luna", "chat", "automatic"],
    ["explabs", "gpt-5.6-luna", "responses", "automatic"],
    ["openai", "gpt-5", "responses", "automatic"],
  ])("preserves large %s %s %s prefixes through completed turns, queued prompts and %s compaction", async (provider, model, dialect, compaction) => {
    const requests: CompletionRequest[] = [];
    const affinities: Array<string | undefined> = [];
    const capture = (request: CompletionRequest) => {
      requests.push({ ...successfulRequestSnapshot(provider, model, request), purpose: request.purpose });
      affinities.push(currentSessionAffinity());
      return { provider, model, text: summary, finishReason: "stop" as const };
    };
    stream.mockImplementation(async (request: CompletionRequest, onToken: (text: string) => void, options?: StreamWithProviderOptions) => {
      capture(request);
      options?.onSuccessfulRequest?.(successfulRequestSnapshot(provider, model, request));
      return declaredAnswer(request, summary, onToken);
    });
    complete.mockImplementation(async (request: CompletionRequest) => capture(request));
    session = new SessionController({
      agent: createCurrentAgentPort(),
      provider,
      model,
      sessionId: `cache-${provider}-${dialect}`,
      emit: () => {},
      noHistory: false,
      titleCompleter: async () => "TITLE: Cache continuity",
      persistence: {
        saveSession: async () => {},
        loadPlan: async () => undefined,
        savePlan: async () => {},
        deletePlan: async () => {},
      },
    });
    session.setContextLimitTokens(1_000_000);
    const first = await session.submit(`Explain this evidence without tools:\n${"evidence detail ".repeat(45_000)}`);
    expect(first.status).toBe("completed");
    expect(requests).toHaveLength(1);
    const followUp = await session.submit("Explain the conclusion in more detail without tools.");
    expect(followUp.status).toBe("completed");
    session.enqueue("Explain the remaining implications without tools.");
    session.enqueue("Summarize the explanation without tools.");
    await session.drain();
    expect(requests).toHaveLength(4);
    const last = requests.at(-1)!;
    const requestTokens = accountAssembledRequest({
      provider,
      model,
      messages: last.messages,
      tools: last.tools,
      reasoning: last.thinking,
      stream: true,
    }).accounting.requestTokens;
    expect(requestTokens).toBeGreaterThan(190_000);
    if (compaction === "manual") {
      const compacted = await session.compact(undefined, 2, undefined, { persist: false });
      expect(compacted.summarized).toBe(true);
      expect(requests).toHaveLength(5);
    } else {
      session.setContextLimitTokens(Math.ceil(requestTokens / 0.8));
      const continued = await session.submit("Explain the final implications without tools.");
      expect(continued.status).toBe("completed");
      expect(requests).toHaveLength(6);
      expect(JSON.stringify(requests[5]!.messages).length).toBeLessThan(JSON.stringify(last.messages).length);
    }
    expect(requests[4]!.purpose).toBe("compaction");
    expect(new Set(affinities)).toEqual(new Set([`cache-${provider}-${dialect}`]));
    for (let index = 1; index <= 4; index += 1) {
      const previous = requests[index - 1]!;
      const next = requests[index]!;
      const prefix = wire(previous, dialect);
      expect(JSON.stringify(wire(next, dialect).slice(0, prefix.length)) === JSON.stringify(prefix)).toBe(true);
      expect(next.tools).toEqual(previous.tools);
      expect(next.toolChoice).toEqual(previous.toolChoice);
      expect(next.parallelToolCalls).toEqual(previous.parallelToolCalls);
      expect(next.thinking).toEqual(previous.thinking);
    }
  }, 60_000);

  it.each(["native", "text"] as const)("projects a resumed compaction using the next %s request's prefix", async (toolCalling) => {
    updateConfig({ toolCalling });
    const provider = "openai";
    const model = "gpt-5";
    const requests: CompletionRequest[] = [];
    const response = { provider, model, text: summary, finishReason: "stop" as const };
    complete.mockResolvedValue(response);
    stream.mockImplementation(async (request: CompletionRequest, onToken: (text: string) => void) => {
      requests.push(request);
      return declaredAnswer(request, summary, onToken);
    });
    session = new SessionController({
      agent: createCurrentAgentPort(), mode: "ask", provider, model, emit: () => {}, noHistory: true,
      persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
    });
    session.loadHistory([
      { role: "user", content: "Review the sample." },
      { role: "system", content: `REQUEST CONTEXT\n${"Obsolete turn details. ".repeat(2_000)}` },
      { role: "assistant", content: "The sample passed review." },
    ], { provider, model, contextUsage: { contextTokens: 110_000, contextLimit: 250_000, exact: true } });

    const result = await session.compact();
    expect(result.summarized).toBe(true);
    expect(result.report).toMatchObject({ beforeTokens: 110_000, scope: "assembled-request" });
    expect(session.getState().contextSnapshot).toMatchObject({
      contextTokens: result.report?.afterTokens,
      precision: "estimate",
    });

    expect((await session.submit("What was the conclusion? Answer without tools.")).status).toBe("completed");
    const next = requests.find((request) => request.purpose === "turn")!;
    expect(Boolean(next.tools?.length)).toBe(toolCalling === "native");
    expect(next.messages.slice(1, result.messages.length + 1)).toEqual(result.messages);
    const retained = accountAssembledRequest({
      provider, model, messages: next.messages.slice(0, result.messages.length + 1),
      tools: next.tools, reasoning: next.thinking, stream: true,
    }).accounting;
    expect(result.report?.afterTokens).toBe(retained.requestTokens);
    expect(retained.requestTokens).toBeLessThan(110_000);
  });
});
