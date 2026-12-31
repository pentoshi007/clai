import { describe, expect, it } from "vitest";
import { subagentReportProblem, subagentReportStatus } from "../../src/agent/subagents/report.js";
import { SUBAGENT_LIMITS } from "../../src/store/subagents.js";

const report = (citation: string, status = "complete") => `Status: ${status}
## Findings
The inspected file defines the worker's execution contract; consumers remain unverified.
## Evidence
${citation} defines the execution contract inspected during this investigation.
## Next steps
Inspect consumers before changing the contract.
## Coverage gaps
Tests were not run and callers were not examined.`;

describe("subagent report citations", () => {
  it.each([
    "Dockerfile:12",
    "Makefile:4",
    "src/worker.ts:10-20",
    "src/worker.ts#L10-L20",
    "src/worker.ts lines 10–20",
    "`src/worker.ts` lines 10–20",
    "Dockerfile line 12",
    "https://example.com/documentation#workers",
  ])("accepts filename-and-line evidence or source URLs: %s", (citation) => {
    expect(subagentReportStatus(report(citation))).toBe("completed");
    expect(subagentReportStatus(report(citation, "partial"))).toBe("partial");
  });

  it.each(["Dockerfile", "lines 10–20", "src/worker.ts lines zero", "Dockerfile:0", "source file"])("rejects evidence without a source citation: %s", (citation) => {
    expect(subagentReportStatus(report(citation))).toBeUndefined();
  });

  it.each(["Status: completed", "Status: complete ✅", "**Status: partial** (tests not run)", "Status: partial — no network"])("accepts common status spellings: %s", (line) => {
    const status = line.includes("partial") ? "partial" : "completed";
    expect(subagentReportStatus(report("src/worker.ts:42").replace("Status: complete", line))).toBe(status);
  });

  it.each(["Status: complete is not possible yet", "Status: completely blocked", "Status: unknown"])("still rejects a status that is not a verdict: %s", (line) => {
    expect(subagentReportStatus(report("src/worker.ts:42").replace("Status: complete", line))).toBeUndefined();
  });

  it("accepts headings that extend a required section name", () => {
    const extended = "Status: complete\n## Findings (auth)\nPort 80.\n## Evidence reviewed\nconfig.ts:4\n## Next steps and risks\nNone.\n## Coverage gaps\nNone.";
    expect(subagentReportStatus(extended)).toBe("completed");
    expect(subagentReportStatus(extended.replace("## Evidence reviewed", "## Evidentiary notes"))).toBeUndefined();
  });

  it.each([
    [report("src/worker.ts:42").replace("Status: complete", "Done."), "first line"],
    [report("src/worker.ts:42").replace("## Coverage gaps", "## Other notes"), "## Coverage gaps"],
    [report("a source file"), "file:line or URL"],
  ])("names what a rejected report is missing", (text, hint) => {
    expect(subagentReportProblem(text)).toContain(hint);
  });

  it("accepts a concise cited answer without asking for filler", () => {
    const short = "Status: complete  \n## Findings\nPort 80.\n## Evidence\nconfig.ts:4\n## Next steps\nNone.\n## Coverage gaps\nNone.";
    expect(subagentReportStatus(short)).toBe("completed");
  });

  it("still requires all report sections when a filename citation is present", () => {
    expect(subagentReportStatus(report("Dockerfile:12").replace("## Coverage gaps", "## Other notes"))).toBeUndefined();
  });

  it("accepts substantive reports beyond the former 24000-character limit", () => {
    const findings = `${report("src/worker.ts:42")}\n${"Verified evidence. ".repeat(10_000)}`;
    expect(findings.length).toBeGreaterThan(24_000);
    expect(subagentReportStatus(findings)).toBe("completed");
  });

  it("keeps report validation aligned with the transport byte-safety boundary", () => {
    const findings = `${report("src/worker.ts:42")}\n${"😀".repeat(SUBAGENT_LIMITS.report / 4)}`;
    expect(findings.length).toBeLessThan(SUBAGENT_LIMITS.report);
    expect(subagentReportStatus(findings)).toBeUndefined();
  });

  it("accepts reports exactly at the byte-safety boundary and rejects one byte over it", () => {
    const prefix = report("src/worker.ts:42");
    const findings = prefix + "x".repeat(SUBAGENT_LIMITS.report - Buffer.byteLength(prefix));
    expect(subagentReportStatus(findings)).toBe("completed");
    expect(subagentReportStatus(`${findings}x`)).toBeUndefined();
  });

  it("accepts harmless markdown headings and status emphasis while rejecting missing sections", () => {
    const formatted = `**Status:** complete\n### **Findings:**\nPort 80.\n## Evidence\nconfig.ts:4\n## **Next steps**\nNone.\n## Coverage gaps\nNone.`;
    expect(subagentReportStatus(formatted)).toBe("completed");
    expect(subagentReportStatus(formatted.replace("## Coverage gaps", "## Notes"))).toBeUndefined();
  });

  it("accepts extensionless and directory-qualified implementation changes while rejecting vague ones", () => {
    const implementReport = (changes: string) => `Status: complete\n## Summary\nUpdated config.\n## Changes\n${changes}\n## Verification\nCI pending.\n## Handoff\nNone.`;
    expect(subagentReportStatus(implementReport("- Updated Dockerfile"), "implement")).toBe("completed");
    expect(subagentReportStatus(implementReport("- bin/clai"), "implement")).toBe("completed");
    expect(subagentReportStatus(implementReport("- No file changes."), "implement")).toBe("completed");
    expect(subagentReportStatus(implementReport("- Updated build setup"), "implement")).toBeUndefined();
  });
});
