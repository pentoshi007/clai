import { describe, expect, it } from "vitest";
import { isMainAgentTargetCall } from "../../src/agent/subagents/hacker-scope-guard.js";
import { HACKER_ORCHESTRATION_OVERLAY } from "../../src/agent/subagents/hacker-orchestrator-prompt.js";
import { engagementActionsForToolCall } from "../../src/safety/engagement-policy.js";
import type { ToolCall } from "../../src/types.js";

const url = "https://service.example.test/status";
const target = (call: ToolCall) => isMainAgentTargetCall(call, undefined, ["service.example.test"]);

describe("manager follow-ups on existing work", () => {
  it.each([
    `git grep -n -F '${url}' -- reports`,
    `git --no-pager grep --line-number --fixed-strings -e '${url}' -- reports`,
    `rg -F '${url}' reports | sed -n '1,4p;9,12p'`,
    `printf '%s\\n' '${url}' | wc -c`,
    `rg -F '${url}' reports | sed -n '1,10p'`,
  ])("treats URLs in local evidence as data: %s", command => {
    const call = { name: "shell.exec", args: { command } };
    expect(target(call)).toBe(false);
    expect(engagementActionsForToolCall(call)).toEqual([]);
  });

  it("checks a known target after resolving an MCP call without blocking unrelated tools", () => {
    const name = "mcp.reader.fetch";
    expect(target({ name: "mcp.call", args: { name, arguments: { url } } })).toBe(true);
    expect(target({ name, args: { url } })).toBe(true);
    expect(target({ name, args: { url: "https://docs.example.test/help" } })).toBe(false);
    expect(target({ name: "mcp.tools", args: { query: url } })).toBe(false);
  });

  it("keeps explicit edits on existing work local instead of triggering a new delegation", () => {
    expect(target({ name: "fs.edit", args: { path: "reports/summary.md", oldText: url, newText: "archived" } })).toBe(false);
    expect(HACKER_ORCHESTRATION_OVERLAY).toContain("small requested edits");
    expect(HACKER_ORCHESTRATION_OVERLAY).toContain("without spawning");
  });

  it.each([`git grep -n '${url}' && curl '${url}'`, `printf '%s\\n' '${url}' | curl '${url}'`])("retains the guard on real outbound actions: %s", command => {
    expect(target({ name: "shell.exec", args: { command } })).toBe(true);
  });
});
