import { describe, expect, it } from "vitest";
import { providerIds } from "../../src/types.js";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import { renderAgentSystemPrompt, renderCompactAgentSystemPrompt } from "../../src/prompts/index.js";
import { getToolDefinitions, RUNNER_META_TOOL_NAMES } from "../../src/tools/definitions.js";
import { isQuietMetaTool } from "../../src/app/adapters/quiet-meta-tools.js";

describe("turn.end removal", () => {
  it("removes turn.end from tool registry and quiet meta tools", () => {
    expect(RUNNER_META_TOOL_NAMES.has("turn.end")).toBe(false);
    expect(isQuietMetaTool("turn.end")).toBe(false);
    expect(getToolDefinitions().some((entry) => entry.name === "turn.end")).toBe(false);
  });

  it("omits turn.end guidance from every prompt variant", () => {
    const prompts = [
      renderAgentSystemPrompt("fs.read", { nativeTools: false }),
      renderAgentSystemPrompt("fs.read", { nativeTools: true }),
      renderAgentSystemPrompt("fs.read", { nativeTools: true, slimNative: false }),
      renderCompactAgentSystemPrompt("fs.read", { nativeTools: false }),
      renderCompactAgentSystemPrompt("fs.read", { nativeTools: true }),
    ];
    for (const prompt of prompts) {
      expect(prompt).not.toMatch(/turn[ .]end/i);
      expect(prompt).not.toMatch(/\S {2}\S/);
    }
    expect(prompts[0]).toContain("- After tools run, read outputs, then next tools or final prose.");
    expect(prompts[3]).toContain("After a tool result, next call or concise final answer.");
  });

  it.each(["ask", "plan", "agent"] as const)("omits turn.end on every %s route", (mode) => {
    const routing = createToolRouting({
      mode,
      mcpPresent: false,
      subagents: false,
      toolCalling: "native",
      useCompactSystemPrompt: () => false,
    });
    for (const provider of providerIds) {
      expect(routing.routeToolNames(provider, "test-model")).not.toContain("turn.end");
      expect(routing.selectToolDefs(true, false, provider, "test-model")?.map(({ name }) => name)).not.toContain("turn.end");
      for (const native of [false, true]) {
        expect(routing.buildStableSystemContent(native, provider, "test-model")).not.toMatch(/turn[ .]end/i);
      }
    }
  });
});
