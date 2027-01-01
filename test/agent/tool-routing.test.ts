import { describe, expect, it } from "vitest";
import { clearModelVisionCapabilities, registerModelVisionCapability } from "../../src/llm/capabilities.js";
import { availableToolNames } from "../../src/tools/registry.js";
import { getToolDefinitions, RUNNER_META_TOOL_NAMES } from "../../src/tools/definitions.js";
import {
  createToolRouting,
  type ToolRoutingInput,
} from "../../src/agent/turn/tool-routing.js";

const routing = (overrides: Partial<ToolRoutingInput> = {}) =>
  createToolRouting({
    mode: "agent",
    mcpPresent: false,
    subagents: false,
    toolCalling: "auto",
    useCompactSystemPrompt: () => false,
    ...overrides,
  });

describe("tool routing", () => {
  it.each([false, true])("shares a tasks-only creation schema and prefix across modes (compact=%s)", (compact) => {
    const agent = routing({ useCompactSystemPrompt: () => compact });
    const plan = routing({ mode: "plan", useCompactSystemPrompt: () => compact });
    const tools = agent.selectToolDefs(true, compact, "openai", "gpt-4o-mini")!;
    expect(tools.find(tool => tool.name === "plan.create")?.parameters.required).toEqual(["tasks"]);
    expect(tools).toEqual(plan.selectToolDefs(true, compact, "openai", "gpt-4o-mini"));
    for (const native of [true, false]) {
      const system = agent.buildStableSystemContent(native, "openai", "gpt-4o-mini");
      expect(system).toBe(plan.buildStableSystemContent(native, "openai", "gpt-4o-mini"));
      expect(system).toContain('plan.create with {"goal":"<short outcome>","kind":"<work category>","tasks":');
    }
  });

  it.each([false, true])("keeps scheduling optional and stable (compact=%s)", compact => {
    const agent = routing({ useCompactSystemPrompt: () => compact, mcpPresent: true });
    const route = ["openai", "gpt-4o-mini"] as const;
    const names = new Set(agent.routeToolNames(...route));
    const base = getToolDefinitions().filter(tool => names.has(tool.name));
    const tools = agent.selectToolDefs(true, compact, ...route)!;
    const schedulable = /^(?:fs\.|shell\.exec$|http\.fetch$|web\.|image\.|pdf\.read$)/;
    expect(tools.map(t => t.name)).toEqual(base.map(t => t.name));
    expect(tools.map(t => t.parameters.required)).toEqual(base.map(t => t.parameters.required));
    expect(tools.filter(t => t.parameters.properties.after).map(t => t.name))
      .toEqual(base.map(t => t.name).filter(name => schedulable.test(name)));
    expect(base.some(t => t.parameters.properties.after)).toBe(false);
    const shell = tools.find(tool => tool.name === "shell.exec")!;
    expect(shell.parameters.properties.after.description).toContain("independent foreground");
    expect(JSON.stringify(agent.selectToolDefs(true, compact, ...route))).toBe(JSON.stringify(tools));
    for (const native of [true, false]) {
      const system = agent.buildStableSystemContent(native, ...route);
      expect(system).toContain("Run independent tools and foreground commands in parallel");
      expect(system).toContain("after:[]");
      expect(system).toContain("shared outputs, ports or locks");
      expect(system.match(/after:\[1,2\]/g)).toHaveLength(1);
      expect(agent.buildStableSystemContent(native, ...route)).toBe(system);
    }
  });
});

describe("native tool selection", () => {
  it("keeps the tool list independent of skill availability so the cache prefix stays stable", () => {
    const names = routing().routeToolNames("nvidia", "test-model");
    if (availableToolNames().includes("image.ocr")) {
      expect(names).toContain("image.ocr");
    }
    expect(names).toContain("skill.load");
    expect(names).toContain("skill.list");

    const withSkills = routing().routeToolNames("nvidia", "test-model");
    expect(withSkills).toContain("skill.load");
    expect(withSkills).toContain("skill.list");
    if (availableToolNames().includes("image.ocr")) {
      expect(withSkills).toContain("image.ocr");
    }
  });

  it("adds the stable MCP wrapper and controls only when a runtime exists", () => {
    const withoutRuntime = routing().routeToolNames("nvidia", "test-model");
    expect(withoutRuntime).not.toContain("mcp.call");
    expect(withoutRuntime).not.toContain("mcp.list");

    const withRuntime = routing({
      mcpPresent: true,
    }).routeToolNames("nvidia", "test-model");
    expect(withRuntime).toContain("mcp.call");
    expect(withRuntime).toContain("mcp.list");
  });

  it("reports the dialect and native flag together", () => {
    const native = routing().resolveNativeTools("nvidia", "test-model");
    expect(native.native).toBe(native.dialect !== "none");

    const textOnly = routing({ toolCalling: "text" }).resolveNativeTools(
      "nvidia",
      "test-model",
    );
    expect(textOnly.dialect).toBe("none");
    expect(textOnly.native).toBe(false);
  });

  it("omits definitions entirely when native tools are off", () => {
    expect(
      routing().selectToolDefs(false, false, "nvidia", "test-model"),
    ).toBeUndefined();
  });
});

describe("routed tool coverage", () => {
  it("allows routed names plus runner meta tools and includes the MCP wrapper", () => {
    const defs = routing({
      mcpPresent: true,
    }).selectToolDefs(true, false, "nvidia", "test-model");

    expect(defs).toBeDefined();
    const names = defs!.map((definition) => definition.name);
    expect(names).toContain("mcp.call");
    for (const name of names) {
      const routed = routing({
        mcpPresent: true,
      }).routeToolNames("nvidia", "test-model");
      expect(routed.includes(name) || RUNNER_META_TOOL_NAMES.has(name)).toBe(true);
    }
  });

  it.each([false, true])("keeps every permitted tool when compact=%s", (mcpPresent) => {
    const route = routing({ mcpPresent });
    const full = route.selectToolDefs(true, false, "nvidia", "test-model")!;
    const compact = route.selectToolDefs(true, true, "nvidia", "test-model")!;
    expect(JSON.stringify(compact)).toBe(JSON.stringify(full));
    expect(full.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(route.routeToolNames("nvidia", "test-model")),
    );
    expect(full.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["fs.replaceLines", "shell.wait", "plan.clear", "terminal.send"]),
    );
  });

  it("retains the MCP wrapper in compact native tool sets", () => {
    const defs = routing({ mcpPresent: true }).selectToolDefs(
      true,
      true,
      "nvidia",
      "test-model",
    );
    expect(defs?.some((definition) => definition.name === "mcp.call")).toBe(true);
  });
});

describe("stable tool prefixes", () => {
  it.each([false, true])("pins the initial compact=%s choice across turn budgets", (initial) => {
    const compactPromptModes = new Map<string, boolean>();
    const first = routing({
      compactPromptModes,
      useCompactSystemPrompt: () => initial,
    }).buildStableSystemContent(true, "nvidia", "test-model");
    const second = routing({
      compactPromptModes,
      useCompactSystemPrompt: () => !initial,
    }).buildStableSystemContent(true, "nvidia", "test-model");
    expect(second).toBe(first);
    expect(first.includes("Professional execution method — applies to every domain")).toBe(!initial);
  });

  it.each([
    { native: true, compact: false },
    { native: true, compact: true },
    { native: false, compact: false },
    { native: false, compact: true },
  ])("sends subagent tools and policy only while orchestration is on (%o)", ({ native, compact }) => {
    const route = (subagents: boolean) => routing({
      subagents,
      toolCalling: native ? "native" : "text",
      useCompactSystemPrompt: () => compact,
    });
    const off = route(false);
    const on = route(true);
    expect(off.routeToolNames("nvidia", "test-model").some((name) => name.startsWith("subagent."))).toBe(false);
    expect(on.routeToolNames("nvidia", "test-model")).toContain("subagent.start");
    expect(off.buildStableSystemContent(native, "nvidia", "test-model")).not.toMatch(/subagent\./);
    expect(on.buildStableSystemContent(native, "nvidia", "test-model")).toMatch(/subagent\./);
    if (native) {
      const names = off.selectToolDefs(true, compact, "nvidia", "test-model")?.map((definition) => definition.name);
      expect(names?.some((name) => name.startsWith("subagent."))).toBe(false);
    }
  });

  it.each([
    { native: true, compact: false },
    { native: true, compact: true },
    { native: false, compact: false },
    { native: false, compact: true },
  ])("reports whether the stable prompt carries the execution rules (%o)", ({ native, compact }) => {
    const route = routing({
      toolCalling: native ? "native" : "text",
      useCompactSystemPrompt: () => compact,
    });
    const system = route.buildStableSystemContent(native, "nvidia", "test-model");
    expect(route.stableSystemIncludesExecutionRules("nvidia", "test-model")).toBe(!compact);
    expect(system.includes("Professional execution method — applies to every domain")).toBe(!compact);
  });

  it.each([
    { native: true, compact: false },
    { native: true, compact: true },
    { native: false, compact: false },
    { native: false, compact: true },
  ])("updates cached schemas and stable prompts when learned vision support changes (%o)", ({ native, compact }) => {
    const model = `routing-cache-probe-${native}-${compact}`;
    registerModelVisionCapability({ provider: "openai", model, vision: false });
    try {
      const route = routing({
        subagents: true,
        toolCalling: native ? "native" : "text",
        useCompactSystemPrompt: () => compact,
      });
      expect(route.buildStableSystemContent(native, "openai", model)).not.toContain("image.view");
      if (native) {
        expect(route.selectToolDefs(true, compact, "openai", model)?.some((tool) => tool.name === "image.view")).toBe(false);
      }
      registerModelVisionCapability({ provider: "openai", model, vision: true });
      const updated = route.buildStableSystemContent(native, "openai", model);
      if (native && compact) {
        expect(updated).not.toContain("image.view");
      } else {
        expect(updated).toContain("image.view");
      }
      if (native) {
        expect(route.selectToolDefs(true, compact, "openai", model)?.some((tool) => tool.name === "image.view")).toBe(true);
      }
    } finally {
      clearModelVisionCapabilities();
    }
  });

  it.each([
    { identity: "developer" as const, native: true, compact: false },
    { identity: "developer" as const, native: true, compact: true },
    { identity: "developer" as const, native: false, compact: false },
    { identity: "developer" as const, native: false, compact: true },
    { identity: "hacker" as const, native: true, compact: false },
    { identity: "hacker" as const, native: true, compact: true },
    { identity: "hacker" as const, native: false, compact: false },
    { identity: "hacker" as const, native: false, compact: true },
  ])("keeps standalone routing isolated when orchestration is off (%o)", ({ identity, native, compact }) => {
    const route = routing({
      identity,
      subagents: false,
      toolCalling: native ? "native" : "text",
      useCompactSystemPrompt: () => compact,
    });
    const names = route.routeToolNames("openai", "gpt-4o-mini");
    expect(names.some((name) => name.startsWith("subagent.") || name === "orchestration.status")).toBe(false);
    const system = route.buildStableSystemContent(native, "openai", "gpt-4o-mini");
    expect(system).not.toMatch(/subagent\.reviewDone|orchestration\.status/);
    if (identity === "developer") {
      expect(names).toContain("plan.create");
      expect(names).not.toContain("findings.add");
    } else {
      expect(names).toContain("findings.add");
      expect(names).toContain("turn.end");
      expect(names).not.toContain("plan.create");
    }
    if (native) {
      const defs = route.selectToolDefs(true, compact, "openai", "gpt-4o-mini")?.map((tool) => tool.name) ?? [];
      expect(defs.some((name) => name.startsWith("subagent.") || name === "orchestration.status")).toBe(false);
    }
  });
});
