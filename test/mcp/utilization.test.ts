import { expect, it, vi } from "vitest";
import type { CompletionResult, ToolCall } from "../../src/types.js";
import { scenarios, withFixture } from "../../scripts/mcp-benchmark/fixture.js";
import { retrieval, summarize, usageCounters } from "../../scripts/mcp-benchmark/metrics.js";
import { runSample } from "../../scripts/mcp-benchmark/run.js";

function reply(call: ToolCall, cached?: number): CompletionResult {
  return {
    provider: "free", model: "fixture", text: "", toolCalls: [{ ...call, id: `call-${call.name}` }],
    usage: { exact: true, promptTokens: 220, completionTokens: 20, totalTokens: 240, cachedPromptTokens: cached },
  };
}

it("compares the prior substring matching to scored retrieval with labelled tasks", async () => {
  await withFixture(async runtime => {
    const tools = runtime.toolNames().map(name => runtime.currentTool(name)!);
    const { scores } = retrieval(tools);
    expect(scores).toMatchObject([{ method: "substring", top1: 10 }, { method: "bm25", queries: 12, top1: 12, mrr: 1 }]);
  });
});

it("counts discovery, first selection, schema rejection, retry and cache hits separately", async () => {
  await withFixture(async runtime => {
    const name = "mcp.bench.getParcelEta";
    const responses = [
      reply({ name: "mcp.tools", args: { names: [name] } }, 0),
      reply({ name: "mcp.call", args: { name, arguments: {} } }, 120),
      reply({ name: "mcp.call", args: { name, arguments: { trackingCode: "ZX-91" } } }, 200),
    ];
    const row = await runSample(runtime, "adaptive", scenarios[0]!, 2, async () => responses.shift()!);
    expect(row).toMatchObject({ correctSelection: true, success: true, argumentFailures: 1, discoveryCalls: 1 });
    expect(summarize([row])[0]).toMatchObject({ cacheHits: 2, cacheReports: 3, cachedTokens: 320, inputTokens: 660, repeatCachedTokens: 320 });
  });
});

it("does not count missing usage as a cache miss or substitute estimates", async () => {
  expect(usageCounters(undefined)).toEqual({ input: null, cached: null });
  await withFixture(async runtime => {
    const row = await runSample(runtime, "eager", scenarios[0]!, 1, async () => reply({ name: "shell.exec", args: { command: "no" } }));
    expect(runtime.attempts).toHaveLength(0);
    expect(row).toMatchObject({ success: false, correctSelection: false, invalidCalls: 4 });
    expect(summarize([row])[0]).toMatchObject({ cacheHits: null, cacheReports: 0, cachedTokens: null, inputTokens: 880 });
  });
});

it("checks both arguments of a real fixture chain in one model request", async () => {
  vi.stubEnv("CLAI_MCP_CODE_MODE", "1");
  try {
    await withFixture(async runtime => {
      const code = 'const x=call("mcp.bench.findAccountByEmail",{email:"ada@example.test"}); const y=call("mcp.bench.getAccountBalance",{accountId:x.accountId}); return y.value;';
      const row = await runSample(runtime, "code", scenarios[2]!, 1, async () => reply({ name: "mcp.execute", args: { code } }));
      expect(row).toMatchObject({ success: true, correctSelection: true, programs: 1, toolCalls: 1, argumentFailures: 0 });
      expect(runtime.attempts).toHaveLength(2);
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
