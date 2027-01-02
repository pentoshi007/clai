import { expect, it } from "vitest";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import { buildPromptSections } from "../../src/agent/turn/prompt-sections.js";
import { identityHistory } from "../../src/agent/turn/identity-history.js";
import { HACKER_PROFILES, hackerSystemFor } from "../../src/agent/subagents/hacker-profiles.js";
import { PROFILES } from "../../src/agent/subagents/worker-profile.js";
import { HACKER_ROLES } from "../../src/agent/subagents/hacker-types.js";
import { SessionTools } from "../../src/agent/subagents/session-tools.js";
import { canonicalNameFor, wireNameFor } from "../../src/tools/definitions.js";
import type { ChatMessage } from "../../src/types.js";

const developerOnly = /(?:plan|task)\.(?:add|create|clear|move|update)|plan mode|ask mode|PLAN PROTOCOL|TASK UPDATES|parentTaskId/i;
const mainOnly = /findings\.(?:list|add|update|move)/;

it.each([true, false])("partitions stable main prefixes and request context (compact=%s)", compact => {
  for (const subagents of [true, false]) {
    const route = createToolRouting({ identity: "hacker", mode: "agent", subagents, toolCalling: undefined, mcpPresent: true, useCompactSystemPrompt: () => compact });
    const schemas = route.selectToolDefs(true, compact, "openai", "gpt-4o");
    expect(JSON.stringify(schemas)).not.toMatch(developerOnly);
    expect(schemas?.filter(tool => mainOnly.test(tool.name))).toHaveLength(4);
    for (const native of [true, false]) {
      const system = route.buildStableSystemContent(native, "openai", "gpt-4o");
      expect(system).not.toMatch(developerOnly);
      expect(system).toMatch(mainOnly);
      expect(system).toContain("short, clear title");
      expect(system).toContain("F01, F02");
      expect(system).toContain("not its rank");
      expect(route.buildStableSystemContent(native, "openai", "gpt-4o")).toBe(system);
    }
  }
  const sections = buildPromptSections({ mode: "agent", identity: "hacker", prompt: "", systemSections: [], selectedSkillNames: [] });
  expect(JSON.stringify(sections)).not.toMatch(developerOnly);
  expect(canonicalNameFor(wireNameFor("findings.add"))).toBe("findings.add");
});

it("keeps both worker families out of session findings", async () => {
  for (const profile of [...Object.values(PROFILES), ...Object.values(HACKER_PROFILES)]) {
    expect(JSON.stringify(profile.tools)).not.toMatch(mainOnly);
    const child = new SessionTools("child", profile.role ? "hacker" : "developer", { onPlan: () => {}, allowedTools: profile.toolNames });
    await expect(child.run({ name: "findings.add", args: {} })).rejects.toThrow(/denied/);
  }
  for (const role of HACKER_ROLES) {
    const system = hackerSystemFor(role, 65536) + hackerSystemFor(role, 200000);
    expect(system).not.toMatch(mainOnly);
    expect(system).not.toMatch(developerOnly);
  }
});

it("isolates old meta calls without losing the user turn or unpaired native results", () => {
  const history: ChatMessage[] = [
    { role: "user", content: "user request" },
    { role: "assistant", content: "", toolCalls: ["task.add", "findings.list", "fs.read"].map(name => ({ id: name, name, args: {} })) },
    ...["task.add", "findings.list", "fs.read"].map(name => ({ role: "tool" as const, name, toolCallId: name, content: name })),
  ];
  for (const identity of ["developer", "hacker"] as const) {
    const visible = identityHistory(history, identity)!;
    expect(JSON.stringify(visible)).not.toMatch(identity === "developer" ? mainOnly : developerOnly);
    expect(visible[0]).toBe(history[0]);
    expect(visible[1]?.toolCalls?.map(call => call.id)).toEqual(visible.slice(2).map(item => item.toolCallId));
  }
  expect(history[1]?.toolCalls).toHaveLength(3);
});
