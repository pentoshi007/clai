import { describe, expect, it } from "vitest";
import { isMainAgentTargetCall } from "../../src/agent/subagents/hacker-scope-guard.js";
import { HACKER_ORCHESTRATION_OVERLAY } from "../../src/agent/subagents/hacker-orchestrator-prompt.js";
import { engagementActionsForToolCall } from "../../src/safety/engagement-policy.js";
import { commandContainsNetworkScanner, isPentestToolCall } from "../../src/safety/classifier.js";
import type { EngagementScope } from "../../src/store/scope.js";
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
    expect(HACKER_ORCHESTRATION_OVERLAY).toContain("Outbound commands to non-target hosts (package registries, code hosting, documentation) are allowed for you; target interaction belongs to hacker children.");
  });

  it.each([`git grep -n '${url}' && curl '${url}'`, `printf '%s\\n' '${url}' | curl '${url}'`])("retains the guard on real outbound actions: %s", command => {
    expect(target({ name: "shell.exec", args: { command } })).toBe(true);
  });
});

describe("main agent network commands during hacker orchestration", () => {
  const scope: EngagementScope = { authorizedTargets: ["app.example.test"], excludedTargets: ["admin.example.test"] };
  const during = (call: ToolCall) => isMainAgentTargetCall(call, scope, ["child.example.test"]);
  const shell = (command: string): ToolCall => ({ name: "shell.exec", args: { command } });

  it.each([
    "curl https://registry.npmjs.org/react",
    "git clone https://github.com/pentoshi007/clai.git",
    `python3 -c "import urllib.request; print(urllib.request.urlopen('https://docs.python.org/3/').status)"`,
    "npm view react version",
    "nmap --version",
    "nuclei -h && ffuf -V",
  ])("lets the main agent run non-target commands: %s", (command) => {
    expect(during(shell(command))).toBe(false);
  });

  it.each([
    "curl https://app.example.test/",
    "curl -s https://child.example.test/api/v1",
    "nmap -sV 203.0.113.7",
    "nmap --version && nmap scanme.nmap.org",
    "ffuf -u https://docs.example.org/FUZZ -w words.txt",
  ])("refuses authorized targets, live children's hosts and scanners: %s", (command) => {
    expect(during(shell(command))).toBe(true);
  });

  it("applies the same rule to terminal input", () => {
    expect(during({ name: "terminal.send", args: { id: "t1", text: "curl https://registry.npmjs.org/react" } })).toBe(false);
    expect(during({ name: "terminal.send", args: { id: "t1", text: "ssh -p 22 app.example.test" } })).toBe(true);
    expect(during({ name: "terminal.send", args: { id: "t1", text: "ssh admin@app.example.test" } })).toBe(true);
    expect(during(shell("ssh deploy@child.example.test uptime"))).toBe(true);
  });

  it("does not count version and help probes as network scanners", () => {
    expect(commandContainsNetworkScanner("nmap --version")).toBe(false);
    expect(commandContainsNetworkScanner("sqlmap --help | head -5")).toBe(false);
    expect(commandContainsNetworkScanner("nmap -V; gobuster version")).toBe(false);
    expect(commandContainsNetworkScanner("nmap -v 10.0.0.1")).toBe(true);
    expect(commandContainsNetworkScanner("nmap --version && nmap 10.0.0.1")).toBe(true);
    expect(isPentestToolCall(shell("nmap --version"))).toBe(false);
  });
});
