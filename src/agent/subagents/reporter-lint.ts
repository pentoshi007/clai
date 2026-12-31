import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { readSafeFile } from "./atomic-store.js";
import { lintSubmission, type LintIssue } from "./hacker-engines/submission-linter.js";
import { findingNumber, type FindingRecord, type OrchestrationState } from "./hacker-types.js";

const MAX_REPORT_BYTES = 4 * 1024 * 1024;
const SUBMISSION_REF = /submission[\\/](F-\d+-[a-z0-9-]+)/i;

function withinDir(root: string, candidate: string): boolean {
  const base = process.platform === "win32" ? root.toLowerCase() : root;
  const target = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

export interface ReporterLintOutcome {
  readonly status: "pass" | "bounce" | "escalate" | "skipped";
  readonly message?: string | undefined;
  readonly submissionDir?: string | undefined;
}

function sameFinding(left: string, right: string): boolean {
  const leftNumber = findingNumber(left);
  const rightNumber = findingNumber(right);
  if (leftNumber !== undefined && rightNumber !== undefined) return leftNumber === rightNumber;
  return left.trim().toUpperCase() === right.trim().toUpperCase();
}

function matchesParentIds(id: string, parentFindingIds: readonly string[]): boolean {
  return parentFindingIds.some((parent) => sameFinding(id, parent));
}

function submissionDirFor(targetDir: string, report: string, parentFindingIds: readonly string[]): string | undefined {
  const referenced = SUBMISSION_REF.exec(report)?.[1];
  if (referenced && (!parentFindingIds.length || matchesParentIds(referenced, parentFindingIds))) {
    return join(targetDir, "submission", referenced);
  }
  const root = join(targetDir, "submission");
  if (!existsSync(root)) return undefined;
  const dirs = readdirSync(root).filter((name) => /^F-\d+-/i.test(name));
  const match = dirs.find((name) => matchesParentIds(name, parentFindingIds));
  return match ? join(root, match) : undefined;
}

function formatIssues(issues: readonly LintIssue[]): string {
  return issues.map((issue) => `- ${issue.rule}${issue.line ? ` (line ${issue.line})` : ""}: ${issue.message}`).join("\n");
}

function findingFor(state: OrchestrationState | undefined, parentFindingIds: readonly string[]): FindingRecord | undefined {
  return state?.findings.find((finding) => matchesParentIds(finding.id, parentFindingIds));
}

function safeFileExists(submissionDir: string, relative: string): boolean {
  const root = resolve(submissionDir);
  const candidates = [resolve(root, relative), resolve(root, "attachments", relative)];
  for (const candidate of candidates) {
    if (!withinDir(root, candidate)) continue;
    try {
      if (lstatSync(candidate).isFile()) return true;
    } catch {
    }
  }
  return false;
}

function missingReportOutcome(report: string, lintRetries: number, submissionDir?: string): ReporterLintOutcome {
  const complete = /^Status:\s*complete\b/i.test(report.trimStart());
  if (complete && lintRetries < 1) {
    const target = submissionDir ? join(submissionDir, "report.md") : "submission/F-NN-<slug>/report.md";
    return { status: "bounce", message: `Missing ${target}. Write report.md before completing.`, ...(submissionDir ? { submissionDir } : {}) };
  }
  return { status: "skipped", ...(submissionDir ? { submissionDir } : {}) };
}

export function lintReporterSubmission(input: {
  readonly targetDir: string;
  readonly report: string;
  readonly parentFindingIds: readonly string[];
  readonly lintRetries: number;
  readonly state: OrchestrationState | undefined;
}): ReporterLintOutcome {
  const submissionDir = submissionDirFor(input.targetDir, input.report, input.parentFindingIds);
  if (!submissionDir) {
    if (!input.parentFindingIds.length) return { status: "skipped" };
    return missingReportOutcome(input.report, input.lintRetries);
  }
  const report = readSafeFile(join(submissionDir, "report.md"), MAX_REPORT_BYTES);
  if (report === undefined) return missingReportOutcome(input.report, input.lintRetries, submissionDir);
  const finding = findingFor(input.state, input.parentFindingIds);
  const result = lintSubmission({
    report,
    ...(finding ? { evidenceVersion: finding.evidenceVersion, reportEvidenceVersion: finding.reportEvidenceVersion ?? finding.evidenceVersion } : {}),
    exists: (relative) => safeFileExists(submissionDir, relative),
  });
  if (result.ok) return { status: "pass", submissionDir };
  const errors = result.issues.filter((issue) => issue.severity === "error");
  const message = `SubmissionLinter failed for ${submissionDir}:\n${formatIssues(errors)}`;
  return { status: input.lintRetries < 1 ? "bounce" : "escalate", message, submissionDir };
}
