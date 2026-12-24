import { parseArgs } from "node:util";
import { estimateMessagesTokens, estimateToolSchemaTokens } from "../src/agent/request-accounting.js";
import { freeProvider, isKeylessModel } from "../src/llm/free.js";
import { openaiProvider } from "../src/llm/openai.js";
import { anthropicProvider } from "../src/llm/anthropic.js";
import { supportsMcpSearch } from "../src/llm/mcp-search.js";
import { scenarios, withFixture, type BenchmarkRuntime } from "./mcp-benchmark/fixture.js";
import { retrieval, summarize, type Sample } from "./mcp-benchmark/metrics.js";
import { requestFor, runSample, type Variant } from "./mcp-benchmark/run.js";

const { values } = parseArgs({ options: {
  live: { type: "string" }, model: { type: "string" }, repeat: { type: "string", default: "2" },
} });
const repeat = Number(values.repeat);
if (!Number.isInteger(repeat) || repeat < 2 || repeat > 10) throw Error("Use --repeat 2 through 10.");
const variants: Variant[] = ["eager", "adaptive", "code"];

function offline(runtime: BenchmarkRuntime) {
  const tools = runtime.toolNames().map(name => runtime.currentTool(name)!);
  const estimates = variants.map(variant => ({ variant, firstRequestEstimatedTokens: scenarios.map(task => {
    const request = requestFor(runtime, variant, task);
    return estimateMessagesTokens(request.messages) + estimateToolSchemaTokens(request.tools);
  }) }));
  return { tools: tools.length, retrieval: retrieval(tools), estimates };
}

function selectProvider(providerId: string, model: string) {
  const provider = [freeProvider, openaiProvider, anthropicProvider].find(entry => entry.id === providerId);
  if (!provider || !model) throw Error("Specify --live free|openai|anthropic and --model <model>.");
  if (provider.id === "free" && !isKeylessModel(model)) throw Error("Choose an explicitly keyless model.");
  const apiKey = provider.id === "free" ? undefined : process.env[provider.envVar!];
  if (provider.id !== "free" && !apiKey) throw Error(`Set ${provider.envVar} before running.`);
  return { provider, apiKey };
}

async function live(runtime: BenchmarkRuntime, providerId: string, model: string) {
  const { provider, apiKey } = selectProvider(providerId, model);
  if (supportsMcpSearch(provider.id, model)) variants.push("native");
  process.env.CLAI_MCP_CODE_MODE = "1";
  const samples: Sample[] = [];
  const controls = { provider: provider.id, model };
  for (let pass = 1; pass <= repeat; pass++) {
    const order = pass % 2 ? variants : [...variants].reverse();
    for (const scenario of scenarios) {
      for (const variant of order) {
        const sample = await runSample(runtime, variant, scenario, pass, request => provider.complete({
          ...request, ...controls, signal: AbortSignal.timeout(60_000),
        }, { apiKey }));
        samples.push(sample);
        console.error(JSON.stringify(sample));
      }
    }
  }
  return { ...controls, repeat, totals: summarize(samples), samples };
}

await withFixture(async runtime => {
  const measured = values.live ? await live(runtime, values.live, values.model ?? "") : undefined;
  console.log(JSON.stringify({ ...offline(runtime), measured }, null, 2));
});
