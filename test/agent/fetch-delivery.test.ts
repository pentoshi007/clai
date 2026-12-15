import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { ClientRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgentTurn } from "../../src/agent/runner.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { getToolDefinitions } from "../../src/tools/definitions.js";
import { runToolCall } from "../../src/tools/registry.js";
import type { WebFetchOptions } from "../../src/tools/web/fetch.js";
import type { WebFetchArgs } from "../../src/tools/web/types.js";
import type { CompletionRequest, ToolCall } from "../../src/types.js";
import { wirePrefix, type Prefix } from "./wire-prefix.js";

const stream = vi.hoisted(() => vi.fn());
const page = vi.hoisted(() => vi.fn<() => string>());
vi.mock("../../src/llm/router.js", async (original) => ({
  ...await original<typeof import("../../src/llm/router.js")>(), streamWithProvider: stream,
}));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => undefined }));
vi.mock("../../src/tools/web/search.js", () => ({
  webSearch: async () => ({ ok: true, output: "https://example.test/one\nhttps://example.test/two" }),
}));
vi.mock("../../src/tools/web/fetch.js", async (original) => {
  const { webFetch } = await original<typeof import("../../src/tools/web/fetch.js")>();
  const core = {
    dnsLookup: async () => ({ address: "93.184.216.34", family: 4 }),
    httpsRequest: () => {
      const response = Object.assign(Readable.from([Buffer.from(page())]), { statusCode: 200, headers: { "content-type": "text/plain" } });
      const request = Object.assign(new EventEmitter(), { end: () => request.emit("response", response) });
      return request as ClientRequest;
    },
  };
  return { webFetch: (args: WebFetchArgs, options: WebFetchOptions) => webFetch(args, { ...options, core }) };
});

const url = "https://example.test/one";
const text = ["Start", "a".repeat(18_000), "MIDDLE OF THE PAGE", "b".repeat(18_000), "End"].join("\n");
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fetch-delivery-"));
  vi.stubEnv("CLAI_ARTIFACT_DIR", dir);
  page.mockReset().mockReturnValue(text);
  stream.mockReset();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function nextModelMessage(call: ToolCall | ToolCall[], contextLimitTokens = 128_000) {
  const route = { provider: "openai", model: "gpt-test" } as const;
  const end = { name: "turn.end", args: { reason: "answered", answer: "Page reviewed." } };
  const calls = Array.isArray(call) ? call : [call];
  const messages: string[] = [];
  stream.mockImplementation(async (request: CompletionRequest) => {
    const replies = messages.length ? [end] : calls;
    const toolCalls = replies.map((reply, index) => ({ ...reply, id: `step-${messages.length}-${index}` }));
    messages.push(request.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n"));
    return { ...route, text: "", finishReason: "tool_calls", toolCalls };
  });
  await runAgentTurn("Read the documentation.", {
    ...route, contextLimitTokens, toolCalling: "native", session: createSessionPolicy(crypto.randomUUID()),
  });
  expect(messages).toHaveLength(2);
  return messages[1]!;
}

describe("fetch delivery through the real agent", () => {
  it("keeps the middle of a normal response in the next provider request", async () => {
    const delivered = await nextModelMessage({ name: "web.fetch", args: { url } });
    expect(delivered.includes(text)).toBe(true);
    expect(page).toHaveBeenCalledTimes(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it("delivers raw HTTP markup and metadata together in a single request", async () => {
    const source = `<main>${text}</main><!-- last byte -->`;
    const fetch = vi.fn(async () => new Response(source, { headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetch);
    const delivered = await nextModelMessage({ name: "http.fetch", args: { url } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(delivered.includes(source)).toBe(true);
    expect(delivered).toContain("bodySha256=");
    expect(await readdir(dir)).toEqual([]);
  });

  it("uses the smaller session budget to substitute a usable reference, not a clipped page", async () => {
    const delivered = await nextModelMessage({ name: "web.fetch", args: { url } }, 32_000);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const path = join(dir, files[0]!);
    expect(delivered.split(path)).toHaveLength(2);
    expect(delivered).not.toContain("MIDDLE OF THE PAGE");
    const result = await runToolCall({ name: "fs.read", args: { path, pattern: "MIDDLE OF THE PAGE", context: 0 } });
    expect(result.output).toContain("MIDDLE OF THE PAGE");
    expect(page).toHaveBeenCalledTimes(1);
  });
});

describe("fetch batch delivery and selection", () => {
  it("shares one context allowance across simultaneous fetches", async () => {
    const calls = [1, 2, 3, 4].map(i => ({ name: "web.fetch", args: { url: `${url}/${i}` } }));
    const delivered = await nextModelMessage(calls);
    const files = await readdir(dir);
    expect(page).toHaveBeenCalledTimes(calls.length);
    expect(files).toHaveLength(calls.length);
    for (const file of files) expect(delivered).toContain(join(dir, file));
    expect(delivered).not.toContain("MIDDLE OF THE PAGE");
  });

  it("keeps each file reference and complete inline page from fetchTop", async () => {
    page.mockReturnValueOnce(text.repeat(10));
    const delivered = await nextModelMessage({ name: "web.search", args: { query: "docs", fetchTop: 2 } });
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    expect(delivered).toContain(join(dir, files[0]!));
    expect(delivered.includes(text)).toBe(true);
    expect(page).toHaveBeenCalledTimes(2);
  });

  it.each(["http.fetch", "web.fetch"])("allows a URL-only %s call and advertises all selectors as optional", (name) => {
    const schema = getToolDefinitions({ names: [name] })[0]!.parameters;
    expect(schema.required).toEqual(["url"]);
    for (const key of ["maxBytes", "maxOutputBytes", "topLines", "bottomLines"]) {
      expect(schema.properties[key]).toMatchObject({ type: "integer", minimum: 0 });
    }
  });
});

it.each([
  ["openai", "gpt-4o-mini", "chat"],
  ["openai", "gpt-5.4-mini", "responses"],
  ["anthropic", "claude-sonnet-4-5", "anthropic"],
  ["gemini", "gemini-2.5-pro", "gemini"],
] as const)("keeps %s/%s %s prefixes across inline, spilled, and selected results", async (provider, model, route) => {
  const requests: Prefix[] = [];
  const http = vi.fn(async () => new Response("start\n" + "body\n".repeat(32_000) + "SAVED_ONLY\n" + "end\n".repeat(1000)));
  vi.stubGlobal("fetch", http);
  const end = { name: "turn.end", args: { reason: "answered", answer: "Documentation reviewed." } };
  const first = [{ name: "web.fetch", args: { url } }, { name: "http.fetch", args: { url: `${url}/large` } }];
  const search = { name: "web.search", args: { query: "docs", fetchTop: 2 } };
  const selected = { name: "web.fetch", args: { url: `${url}/part`, topLines: 2, maxOutputBytes: 200 } };
  const rounds = [first, [selected], [search], [end]];
  stream.mockImplementation(async (request: CompletionRequest) => {
    const index = requests.length;
    requests.push(wirePrefix(request, route));
    const toolCalls = (rounds[index] ?? [end]).map((call, i) => ({ ...call, id: `fetch-${index}-${i}` }));
    return { provider, model, text: "", finishReason: "tool_calls", toolCalls };
  });
  await runAgentTurn("Read the documentation.", {
    provider, model, session: createSessionPolicy(crypto.randomUUID()), contextLimitTokens: 128_000,
    toolCalling: "native", autoConfirm: true, maxSteps: 6,
  });
  expect(requests).toHaveLength(rounds.length);
  expect(http).toHaveBeenCalledTimes(1);
  expect(page).toHaveBeenCalledTimes(4);
  const files = await readdir(dir);
  expect(files).toHaveLength(1);
  for (const [index, next] of requests.slice(1).entries()) {
    const prior = requests[index]!;
    expect(next.header === prior.header).toBe(true);
    expect(next.timeline.length).toBeGreaterThan(prior.timeline.length);
    expect(next.timeline.slice(0, prior.timeline.length).every((item, i) => item === prior.timeline[i])).toBe(true);
    const sent = next.timeline.join("\n");
    expect(sent.includes("MIDDLE OF THE PAGE")).toBe(true);
    expect(sent.includes("SAVED_ONLY")).toBe(false);
    expect(sent.split(files[0]!).length).toBe(2);
    expect(next.header.includes(files[0]!)).toBe(false);
  }
});
