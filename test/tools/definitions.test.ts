import { describe, expect, it } from "vitest";
import {
  assertDefinitionRegistryConsistency,
  canonicalNameFor,
  getToolDefinitions,
  TOOL_DEFINITIONS,
  wireNameFor,
} from "../../src/tools/definitions.js";
import { availableToolNames, toolRegistry } from "../../src/tools/registry.js";
import { fromWireName, toWireName } from "../../src/llm/tool-protocol.js";

describe("tool definitions", () => {
  it("every registry key has a definition", () => {
    expect(() =>
      assertDefinitionRegistryConsistency(availableToolNames()),
    ).not.toThrow();
  });

  it("wire names are unique and reverse-map (camel + snake aliases)", () => {
    const wires = new Set<string>();
    for (const d of TOOL_DEFINITIONS) {
      expect(wires.has(d.wireName)).toBe(false);
      wires.add(d.wireName);
      expect(d.wireName).toBe(toWireName(d.name));
      expect(fromWireName(d.wireName)).toBe(d.name);
      expect(canonicalNameFor(d.wireName)).toBe(d.name);
      expect(wireNameFor(d.name)).toBe(d.wireName);
    }
    // Models may emit pure snake_case for multi-word segments.
    expect(fromWireName("fs_write_many")).toBe("fs.writeMany");
    expect(fromWireName("fs_replace_lines")).toBe("fs.replaceLines");
    expect(canonicalNameFor("fs_write_many")).toBe("fs.writeMany");
    expect(canonicalNameFor("fs_replace_lines")).toBe("fs.replaceLines");
  });

  it("ask mode excludes mutators", () => {
    const ask = getToolDefinitions({ askMode: true });
    expect(ask.every((d) => d.askMode)).toBe(true);
    expect(ask.some((d) => d.name === "fs.write")).toBe(false);
    expect(ask.some((d) => d.name === "web.search")).toBe(true);
  });

  it("core file tools have required fields matching handlers", () => {
    const write = TOOL_DEFINITIONS.find((d) => d.name === "fs.write")!;
    expect(write.parameters.required).toEqual(["path", "content"]);
    expect(toolRegistry["fs.write"]).toBeTypeOf("function");
  });

  it("exposes grouped task updates without requiring legacy single fields", () => {
    const task = TOOL_DEFINITIONS.find((d) => d.name === "task.update")!;
    const { required, properties } = task.parameters;
    expect(task.wireName).toBe("task_update");
    expect(task.mutates).toBe(true);
    expect(task.description).toContain("verifying its own acceptance criteria");
    expect(getToolDefinitions({ askMode: true })).not.toContain(task);
    expect(required ?? []).toEqual([]);
    expect(properties.taskId).toHaveProperty("type", "string");
    expect(properties.updates).toMatchObject({
      type: "array",
      minItems: 1,
      items: {
        required: ["state", "taskIds"],
        properties: {
          state: properties.state,
          taskIds: { type: "array", minItems: 1, items: { type: "string" } },
          note: { type: "string" },
        },
      },
    });
  });

  it("task.update includes failed; agent.handoff is defined", () => {
    const task = TOOL_DEFINITIONS.find((d) => d.name === "task.update")!;
    const state = task.parameters.properties.state as {
      enum?: string[];
    };
    expect(state.enum).toContain("failed");
    const read = TOOL_DEFINITIONS.find((d) => d.name === "job.read")!;
    expect(Object.keys(read.parameters.properties)).toEqual(["jobId", "notificationId", "summary"]);
    expect(read.parameters.required ?? []).toEqual([]);
    expect(read.mutates).toBe(true);
    expect(TOOL_DEFINITIONS.find((d) => d.name === "task.read")).toBeUndefined();
    const handoff = TOOL_DEFINITIONS.find((d) => d.name === "agent.handoff")!;
    expect(handoff.parameters.required).toEqual(["task", "reason"]);
    expect(handoff.askMode).toBeFalsy();
  });

  it("keeps terminal read pagination optional without changing the required cursor", () => {
    const read = TOOL_DEFINITIONS.find(tool => tool.name === "terminal.read")!;
    expect(read.parameters.required).toEqual(["id", "cursor"]);
    expect(read.parameters.properties.maxBytes).toMatchObject({ type: "integer", minimum: 1 });
  });

  it("plan tools expose outcome criteria without prescribing tool steps", () => {
    const plan = TOOL_DEFINITIONS.find((d) => d.name === "plan.create")!;
    const tasks = plan.parameters.properties.tasks as {
      items?: { oneOf?: Array<Record<string, unknown>> };
    };
    const objectVariant = tasks.items?.oneOf?.find(
      (variant) => variant.type === "object",
    ) as { properties?: Record<string, unknown> } | undefined;
    expect(objectVariant?.properties).toHaveProperty("acceptanceCriteria");
    expect(objectVariant?.properties).toHaveProperty("dependencies");
    expect(objectVariant?.properties).toHaveProperty("resourceLocks");

    const add = TOOL_DEFINITIONS.find((d) => d.name === "task.add")!;
    expect(add.parameters.properties).toHaveProperty("acceptanceCriteria");
  });

  it.each(["task.add", "plan.update"])("exposes optional one-based positions for %s batches and entries", name => {
    const { properties } = TOOL_DEFINITIONS.find(tool => tool.name === name)!.parameters;
    const position = expect.objectContaining({ type: "integer", minimum: 1 });
    expect(properties.position).toEqual(position);
    expect(properties.tasks).toMatchObject({
      items: { oneOf: [{ type: "string" }, { properties: { position }, required: ["title"] }] },
    });
  });

  it("web.fetch responseMode enum matches runtime RESPONSE_MODES", () => {
    const fetch = TOOL_DEFINITIONS.find((d) => d.name === "web.fetch")!;
    const mode = fetch.parameters.properties.responseMode as {
      enum?: string[];
    };
    expect(mode.enum).toEqual(["readable", "raw"]);
  });

  it("labels background jobs on shell.exec instead of a separate start tool", () => {
    const exec = TOOL_DEFINITIONS.find((definition) => definition.name === "shell.exec")!;
    expect(exec.parameters.properties.timeoutMs).toBeDefined();
    expect(exec.parameters.properties.name).toMatchObject({ type: "string" });
    expect(TOOL_DEFINITIONS.find((definition) => definition.name === "shell.start")).toBeUndefined();
  });

  it("guides subagent briefs without adding mandatory assignment gates", () => {
    const start = TOOL_DEFINITIONS.find((definition) => definition.name === "subagent.start")!;
    const prompt = start.parameters.properties.prompt as { description?: string };
    const context = start.parameters.properties.context as { description?: string };

    expect(start.parameters.required).toEqual(["title", "prompt"]);
    expect(start.description).toMatch(/target deliverable/i);
    expect(start.description).toMatch(/relevant surfaces and non-goals/i);
    expect(start.description).toMatch(/not a fixed procedure or completion gate/i);
    expect(prompt.description).toMatch(/appropriate depth\/technicality/i);
    expect(context.description).toMatch(/never send the whole conversation or parent system\/project\/skill boilerplate/i);
    expect(start.description).toMatch(/call subagent\.start once per independent assignment in the same response/i);
  });

  it("distinguishes finite, unattended, and prompt-driven execution tools", () => {
    const exec = TOOL_DEFINITIONS.find((definition) => definition.name === "shell.exec")!;
    const terminal = TOOL_DEFINITIONS.find(
      (definition) => definition.name === "terminal.start",
    )!;
    const send = TOOL_DEFINITIONS.find((definition) => definition.name === "terminal.send")!;

    expect(exec.description).toMatch(/persistent servers, watchers, and listeners: background:"always" with a name/i);
    expect(exec.description).toMatch(/readiness probe/i);
    expect(terminal.description).toMatch(/owned.*REPL/i);
    expect(terminal.description).toMatch(/Read until prompt before input/i);
    expect(terminal.description).toMatch(/Finite work: shell\.exec/i);
    expect(terminal.description).toMatch(/unattended services: shell\.exec background:"always"/i);
    expect(send.description).toMatch(/never resend/i);
  });

  it("compact set includes recon essentials (P2-2)", () => {
    const compact = getToolDefinitions({ compact: true });
    const names = new Set(compact.map((d) => d.name));
    for (const n of [
      "web.fetch",
      "web.search",
      "fs.write",
      "shell.exec",
    ]) {
      expect(names.has(n)).toBe(true);
    }
    expect(names.has("http.fetch")).toBe(false);
    expect(names.has("net.scan")).toBe(false);
    expect(names.has("pentest.recon")).toBe(false);
    expect(names.has("dns.lookup")).toBe(false);
    expect(names.has("whois.lookup")).toBe(false);
    expect(names.has("net.context")).toBe(false);
    expect(names.has("pkg.install")).toBe(false);
  });
});
