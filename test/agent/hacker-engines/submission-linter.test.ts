import { describe, expect, it } from "vitest";
import { lintSubmission } from "../../../src/agent/subagents/hacker-engines/submission-linter.js";

const cleanReport = [
  "HIGH",
  "",
  "## Summary",
  "An authenticated user can read another tenant's invoices through the invoice export endpoint.",
  "",
  "## Steps to reproduce",
  "1. Sign in as user A and request the export for invoice 1001.",
  "2. Sign in as user B and request the same export.",
  "",
  "## Impact",
  "Cross-tenant invoice disclosure including billing address and amounts.",
  "",
  "## Attachments",
  "See attachments/poc.py",
].join("\n");

describe("submission linter", () => {
  it("passes a clean compliant report", () => {
    const result = lintSubmission({ report: cleanReport, exists: () => true });
    expect(result.ok).toBe(true);
    expect(result.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("catches objective defects with rule IDs and line numbers", () => {
    const report = [
      "HIGH",
      "Leaked /Users/alice/work/target/notes.md and ../evidence/capture.txt",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature",
      "See attachments/missing.png",
    ].join("\n");
    const result = lintSubmission({ report, exists: () => false });
    expect(result.ok).toBe(false);
    const rules = result.issues.map((issue) => issue.rule);
    expect(rules).toContain("ABSOLUTE_PATH");
    expect(rules).toContain("WORKSPACE_REF");
    expect(rules).toContain("SECRET_LEAK");
    expect(rules).toContain("MISSING_ATTACHMENT");
    expect(result.issues.find((issue) => issue.rule === "ABSOLUTE_PATH")?.line).toBe(2);
  });

  it("fails reports over the hard word limit and warns over the target", () => {
    const long = `HIGH\n${"word ".repeat(1600)}`;
    expect(lintSubmission({ report: long }).issues.some((issue) => issue.rule === "WORD_LIMIT" && issue.severity === "error")).toBe(true);
    const warn = `HIGH\n${"word ".repeat(1100)}`;
    const result = lintSubmission({ report: warn });
    expect(result.ok).toBe(true);
    expect(result.issues.some((issue) => issue.rule === "WORD_COUNT_WARN" && issue.severity === "warning")).toBe(true);
  });

  it("flags stale evidence versions and advisory style issues", () => {
    const result = lintSubmission({
      report: "As an AI, I found a fixture issue — see the video.\n" + "word ".repeat(10),
      evidenceVersion: 2, reportEvidenceVersion: 1,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.rule === "STALE_EVIDENCE_VERSION")).toBe(true);
    const rules = result.issues.map((issue) => issue.rule);
    expect(rules).toContain("AI_MENTION");
    expect(rules).toContain("EM_DASH");
    expect(rules).toContain("VIDEO_REFERENCE");
    expect(rules).toContain("MISSING_SEVERITY");
  });
});
