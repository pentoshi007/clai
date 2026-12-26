import { describe, expect, it } from "vitest";
import {
  EVIDENCE_ECONOMY,
  renderAgentSystemPrompt,
  renderAskSystemPrompt,
  renderCompactAgentSystemPrompt,
} from "../../src/prompts/index.js";

describe("execution contract", () => {
  it("includes the efficiency rule exactly once without session or project instructions", () => {
    const prompts = [
      renderAgentSystemPrompt(""),
      renderAgentSystemPrompt("", { nativeTools: true }),
      renderAgentSystemPrompt("", { nativeTools: true, slimNative: false }),
      renderCompactAgentSystemPrompt(""),
      renderCompactAgentSystemPrompt("", { nativeTools: true }),
      renderAskSystemPrompt(),
      renderAskSystemPrompt({ nativeTools: true }),
    ];
    expect(EVIDENCE_ECONOMY).toContain("approaches that deliver the full outcome, use fewer tokens and tool calls");
    expect(EVIDENCE_ECONOMY).toContain("run safely and independently");
    expect(EVIDENCE_ECONOMY).toContain("never skip them to save tokens");
    for (const prompt of prompts) expect(prompt.split(EVIDENCE_ECONOMY)).toHaveLength(2);
  });

  it.each([false, true])("retains critical behavior in compact prompts (native=%s)", (nativeTools) => {
    const prompt = renderCompactAgentSystemPrompt("fs.read, fs.edit", { nativeTools });
    expect(prompt).toContain("implement only when directed");
    expect(prompt).toContain("An earlier build request is not permission");
    expect(prompt).toContain("batch necessary independent lookups when that actually saves a round trip");
    expect(prompt).toContain("continue from its cursor instead of rerunning");
    expect(prompt).toContain("do not upgrade unrelated dependencies");
    expect(prompt).toContain("do not weaken checks");
    expect(prompt).toContain("negative controls");
    expect(prompt).toContain("No finite check proves all edge cases were covered");
    expect(prompt).not.toContain("No finite assessment proves all vulnerabilities were found");
    expect(prompt).toContain("limits to disclose, not evidence of completion");

    const hacker = renderCompactAgentSystemPrompt("fs.read, fs.edit", { nativeTools, identity: "hacker" });
    expect(hacker).toMatch(/No finite assessment proves all\s+vulnerabilities were found/);
    expect(hacker).toContain("limits to disclose, not evidence of completion");
    expect(hacker).toContain("Load clai-superman-skill");
  });

  it.each([false, true])("keeps full prompts evidence-bound (native=%s)", (nativeTools) => {
    const developer = renderAgentSystemPrompt("fs.read, fs.edit", { nativeTools });
    expect(developer).toContain("preserve installed dependency versions");
    expect(developer).not.toContain("No finite assessment proves all vulnerabilities were found");
    const hacker = renderAgentSystemPrompt("fs.read, fs.edit", { nativeTools, identity: "hacker" });
    expect(hacker).toMatch(/No finite assessment proves all\s+vulnerabilities were found/);
    expect(hacker).toMatch(/coverage\s+limit to report/);
    expect(renderAgentSystemPrompt("fs.read, fs.edit", { nativeTools, pentest: true })).toBe(hacker);
  });
});
