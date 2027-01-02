import { describe, expect, it } from "vitest";
import { HACKER_ORCHESTRATION_OVERLAY } from "../../src/agent/subagents/hacker-orchestrator-prompt.js";
import { engagementActionsForToolCall } from "../../src/safety/engagement-policy.js";
import { commandContainsNetworkScanner, isPentestToolCall } from "../../src/safety/classifier.js";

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
    expect(HACKER_ORCHESTRATION_OVERLAY).toContain("set up the base on a fresh assignment");
    expect(HACKER_ORCHESTRATION_OVERLAY).toContain("instead of running streaks of direct commands");
    expect(HACKER_ORCHESTRATION_OVERLAY).toContain("SUBAGENT INDEX");
    expect(HACKER_ORCHESTRATION_OVERLAY).not.toContain("Direct target probing is not a local follow-up");
    expect(HACKER_ORCHESTRATION_OVERLAY).not.toContain("when delegation is unnecessary");
  });

  it.each([`git grep -n '${url}' && curl '${url}'`, `printf '%s\\n' '${url}' | curl '${url}'`])("retains engagement-policy classification for real outbound actions: %s", command => {
    expect(engagementActionsForToolCall({ name: "shell.exec", args: { command } }).length).toBeGreaterThan(0);
  });
});

describe("network scanner detection", () => {
  it("does not count version and help probes as network scanners", () => {
    expect(commandContainsNetworkScanner("nmap --version")).toBe(false);
    expect(commandContainsNetworkScanner("sqlmap --help | head -5")).toBe(false);
    expect(commandContainsNetworkScanner("nmap -V; gobuster version")).toBe(false);
    expect(commandContainsNetworkScanner("nuclei -h && ffuf -V")).toBe(false);
    expect(commandContainsNetworkScanner("nmap -v 10.0.0.1")).toBe(true);
    expect(commandContainsNetworkScanner("nmap --version && nmap 10.0.0.1")).toBe(true);
    expect(isPentestToolCall({ name: "shell.exec", args: { command: "nmap --version" } })).toBe(false);
    expect(isPentestToolCall({ name: "shell.exec", args: { command: "nmap -sV 203.0.113.7" } })).toBe(true);
  });

  it("reads the host of user@host targets", () => {
    expect(engagementActionsForToolCall({ name: "terminal.send", args: { id: "t1", text: "ssh admin@app.example.test" } }).map((action) => action.target)).toEqual(["app.example.test"]);
  });
});
