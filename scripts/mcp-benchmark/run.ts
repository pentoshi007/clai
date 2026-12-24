import type { CompletionRequest, CompletionResult, ToolCall, ToolResult } from "../../src/types.js";
import { canonicalizeTurnCall } from "../../src/agent/turn/loop/canonicalize-turn-call.js";
import { runMcpAgentTool } from "../../src/agent/turn/mcp-agent-tools.js";
import { createMcpTurnContext } from "../../src/agent/turn/setup/mcp-context.js";
import { getToolDefinitions } from "../../src/tools/definitions.js";
import { mcpCodeDefinition } from "../../src/tools/definitions/mcp-code.js";
import { mcpSearchDefinition } from "../../src/tools/definitions/mcp-search.js";
import { scenarios, type BenchmarkRuntime } from "./fixture.js";
import { usageCounters, type Sample } from "./metrics.js";

export type Variant = "eager" | "adaptive" | "code" | "native";
type Scenario = typeof scenarios[number];
const instructions = "Obtain the requested data using the available tools. Use exact identifiers. Prefer one program for dependent calls when available. Never guess an ID. Stop after obtaining the requested data.";

export function requestFor(runtime: BenchmarkRuntime, variant: Variant, task: Scenario): CompletionRequest {
  const tools = variant === "eager" ? runtime.toolDefinitions() : getToolDefinitions({ names: ["mcp.tools", "mcp.call"] });
  if (variant === "code") tools.push(mcpCodeDefinition);
  if (variant === "native") tools.push(mcpSearchDefinition);
  const request: CompletionRequest = {
    messages: [{ role: "system", content: instructions }, { role: "user", content: task.prompt }],
    tools, toolChoice: "auto", maxTokens: 1024, parallelToolCalls: false,
  };
  if (variant !== "eager") createMcpTurnContext(runtime, "agent", true, task.prompt, 128_000, variant === "code").refresh(request.messages);
  return request;
}

function score(runtime: BenchmarkRuntime, scenario: Scenario, sample: Sample) {
  let index = 0;
  let firstTry = true;
  for (const attempt of runtime.attempts) {
    const step = scenario.steps[index];
    if (!step || attempt.name !== `mcp.bench.${step.name}`) {
      firstTry = false;
      if (!attempt.ok) sample.argumentFailures++;
      continue;
    }
    if (!attempt.ok || attempt.args[step.field] !== step.value) sample.argumentFailures++;
    else index++;
  }
  sample.success = index === scenario.steps.length && sample.programFailures === 0;
  sample.correctSelection = firstTry && scenario.steps.every((step, i) => runtime.attempts[i]?.name === `mcp.bench.${step.name}`);
}

async function dispatch(runtime: BenchmarkRuntime, call: ToolCall, sample: Sample): Promise<ToolResult> {
  const target = canonicalizeTurnCall(call, runtime);
  if (target.name === "mcp.tools" || (sample.variant === "native" && target.name === "mcp.search")) {
    sample.discoveryCalls++;
    return runMcpAgentTool(runtime, target);
  }
  if (sample.variant === "code" && target.name === "mcp.execute") {
    sample.programs++;
    const result = await runMcpAgentTool(runtime, target);
    if (!result.ok) sample.programFailures++;
    return result;
  }
  if (runtime.currentTool(target.name)) return runtime.callTool(target.name, target.args);
  if (target.name === "mcp.call") sample.argumentFailures++;
  else sample.invalidCalls++;
  return { ok: false, output: "Invalid tool or malformed call. Check the supplied schemas." };
}

export async function runSample(
  runtime: BenchmarkRuntime, variant: Variant, scenario: Scenario, repetition: number,
  complete: (request: CompletionRequest) => Promise<CompletionResult>,
): Promise<Sample> {
  const start = performance.now();
  const sample: Sample = {
    variant, task: scenario.id, repetition, elapsedMs: 0, correctSelection: false, success: false,
    discoveryCalls: 0, argumentFailures: 0, invalidCalls: 0, toolCalls: 0, programs: 0, programFailures: 0, rounds: [],
  };
  runtime.attempts.length = 0;
  const request = requestFor(runtime, variant, scenario);
  for (let round = 0; round < 4; round++) {
    const result = await complete(request);
    sample.rounds.push(usageCounters(result.usage));
    if (!result.toolCalls?.length || result.toolCalls.length > 8) break;
    request.messages.push({ role: "assistant", content: result.text, toolCalls: result.toolCalls });
    for (const call of result.toolCalls) {
      sample.toolCalls++;
      const { output, ok } = await dispatch(runtime, call, sample);
      request.messages.push({ role: "tool", content: output, name: call.name, toolCallId: call.id, ok });
    }
    const attempt = runtime.attempts.at(-1);
    if (attempt?.ok && attempt.name === `mcp.bench.${scenario.steps.at(-1)!.name}`) break;
  }
  score(runtime, scenario, sample);
  sample.elapsedMs = Math.round(performance.now() - start);
  return sample;
}
