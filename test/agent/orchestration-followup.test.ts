import { describe, expect, it } from "vitest";
import { HACKER_ORCHESTRATION_OVERLAY } from "../../src/agent/subagents/hacker-orchestrator-prompt.js";
import { engagementActionsForToolCall } from "../../src/safety/engagement-policy.js";

const url = "https://service.example.test/status";

describe("manager follow-ups on existing work", () => {
  it.each([
    `git grep -n -F '${url}' -- reports`,
    `git --no-pager grep --line-number --fixed-strings -e '${url}' -- reports`,
    `rg -F '${url}' reports | sed -n '1,4p;9,12p'`,
    `printf '%s\\n' '${url}' | wc -c`,
    `rg -F '${url}' reports | sed -n '1,10p'`,
  ])("treats URLs in local evidence as data: %s", command => {
    expect(engagementActionsForToolCall({ name: "shell.exec", args: { command } })).toEqual([]);
  });

  it("guides the main agent with prompts instead of restricting direct target interaction", () => {
    expect(HACKER_ORCHESTRATION_OVERLAY).toContain("small requested edits");
    expect(HACKER_ORCHESTRATION_OVERLAY).toContain("without spawning");
    expect(HACKER_ORCHESTRATION_OVERLAY).toContain("Prefer delegating");
    expect(HACKER_ORCHESTRATION_OVERLAY).toContain("SUBAGENT INDEX");
    expect(HACKER_ORCHESTRATION_OVERLAY).not.toContain("Direct target probing is not a local follow-up");
  });

  it.each([`git grep -n '${url}' && curl '${url}'`, `printf '%s\\n' '${url}' | curl '${url}'`])("retains engagement-policy classification for real outbound actions: %s", command => {
    expect(engagementActionsForToolCall({ name: "shell.exec", args: { command } }).length).toBeGreaterThan(0);
  });
});
