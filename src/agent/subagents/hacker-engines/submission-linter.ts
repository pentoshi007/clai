export type LintSeverity = "error" | "warning";

export interface LintIssue {
  readonly rule: string;
  readonly severity: LintSeverity;
  readonly line?: number | undefined;
  readonly message: string;
}

export interface LintResult {
  readonly ok: boolean;
  readonly wordCount: number;
  readonly issues: readonly LintIssue[];
}

export interface LintInput {
  readonly report: string;
  readonly evidenceVersion?: number | undefined;
  readonly reportEvidenceVersion?: number | undefined;
  readonly exists?: ((relativePath: string) => boolean) | undefined;
}

const MAX_WORDS = 1500;
const WARN_WORDS = 1000;
const SEVERITY_WORD = /\b(CRITICAL|HIGH|MEDIUM|LOW)\b/;
const ABSOLUTE_PATH = /(?:\/Users\/|\/home\/|\/private\/var\/|\/var\/folders\/|\/tmp\/|\/opt\/|\/root\/|\b[A-Za-z]:[\\/]|file:\/\/)/;
const WORKSPACE_REF = /(?:\.\.\/(?:evidence|findings)\/|\bruns\/[A-Za-z0-9_-]+\/|\bledger\.md\b)/;
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [^-]*PRIVATE KEY-----/,
  /\bBearer\s+eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\bAKIA[A-Z0-9]{16}\b/,
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/,
];
const ATTACHMENT_REF = /(?:attachments\/[A-Za-z0-9._/-]+|!\[[^\]]*\]\(([^)]+)\))/g;

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

function scanLines(report: string, pattern: RegExp, rule: string, severity: LintSeverity, message: string): LintIssue[] {
  const issues: LintIssue[] = [];
  const lines = report.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (pattern.test(lines[index]!)) issues.push({ rule, severity, line: index + 1, message });
  }
  return issues;
}

function normalizeAttachmentRef(raw: string): string {
  return raw.trim().replace(/\s+["'][^"']*["']$/, "").replace(/^attachments[\\/]/, "").trim();
}

function isTraversalRef(target: string): boolean {
  const segments = target.replace(/\\/g, "/").split("/");
  return target.startsWith("/") || target.startsWith("\\") || segments.includes("..");
}

function attachmentIssues(report: string, exists: ((relativePath: string) => boolean) | undefined): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const match of report.matchAll(ATTACHMENT_REF)) {
    const target = normalizeAttachmentRef(match[1] ?? match[0]);
    if (!target || /^https?:\/\//i.test(target)) continue;
    const line = lineOf(report, match.index ?? 0);
    if (isTraversalRef(target)) {
      issues.push({ rule: "WORKSPACE_REF", severity: "error", line, message: `Attachment path escapes submission/: ${target}` });
      continue;
    }
    if (exists && !exists(target)) {
      issues.push({ rule: "MISSING_ATTACHMENT", severity: "error", line, message: `Referenced attachment does not exist: ${target}` });
    }
  }
  return issues;
}

function secretIssues(report: string): LintIssue[] {
  return SECRET_PATTERNS.flatMap((pattern) => {
    const match = pattern.exec(report);
    return match ? [{ rule: "SECRET_LEAK", severity: "error" as const, line: lineOf(report, match.index), message: "Report contains a live secret or private key; redact it." }] : [];
  });
}

function patternIssue(report: string, pattern: RegExp, rule: string, severity: LintSeverity, message: string): LintIssue[] {
  const match = pattern.exec(report);
  return match ? [{ rule, severity, line: lineOf(report, match.index), message }] : [];
}

function wordCountIssues(wordCount: number): LintIssue[] {
  const issues: LintIssue[] = [];
  if (wordCount > WARN_WORDS) issues.push({ rule: "WORD_COUNT_WARN", severity: "warning", message: `Report is ${wordCount} words; target 500–1000.` });
  if (wordCount > 0 && wordCount < 500) issues.push({ rule: "WORD_COUNT_LOW", severity: "warning", message: `Report is ${wordCount} words; target 500–1000.` });
  return issues;
}

function missingSeverityIssues(report: string): LintIssue[] {
  if (SEVERITY_WORD.test(report)) return [];
  return [{ rule: "MISSING_SEVERITY", severity: "error", line: 1, message: "No bare uppercase severity word (CRITICAL/HIGH/MEDIUM/LOW) found." }];
}

function advisoryIssues(report: string, wordCount: number): LintIssue[] {
  return [
    ...wordCountIssues(wordCount),
    ...missingSeverityIssues(report),
    ...patternIssue(report, /—/, "EM_DASH", "error", "Report contains an em dash; prefer plain punctuation."),
    ...patternIssue(report, /\b(?:as an AI|AI-generated|language model|ChatGPT|Claude|GPT-)\b/i, "AI_MENTION", "error", "Report mentions AI or automation."),
    ...patternIssue(report, /\b(?:fixture|p09-)\b/i, "INTERNAL_JARGON", "error", "Report contains internal fixture jargon."),
    ...patternIssue(report, /\b(?:video|screen recording|loom)\b/i, "VIDEO_REFERENCE", "error", "Report references a video; use screenshots or text."),
  ];
}

export function lintSubmission(input: LintInput): LintResult {
  const report = input.report;
  const wordCount = report.trim() ? report.trim().split(/\s+/).length : 0;
  const issues: LintIssue[] = [];
  if (!report.trim()) issues.push({ rule: "EMPTY_REPORT", severity: "error", message: "Report is empty." });
  if (wordCount > MAX_WORDS) issues.push({ rule: "WORD_LIMIT", severity: "error", message: `Report is ${wordCount} words; hard maximum is ${MAX_WORDS}.` });
  issues.push(...scanLines(report, ABSOLUTE_PATH, "ABSOLUTE_PATH", "error", "Report leaks an absolute local path."));
  issues.push(...scanLines(report, WORKSPACE_REF, "WORKSPACE_REF", "error", "Report references workspace files outside submission/."));
  issues.push(...secretIssues(report));
  issues.push(...attachmentIssues(report, input.exists));
  if (input.evidenceVersion !== undefined && input.reportEvidenceVersion !== undefined && input.evidenceVersion !== input.reportEvidenceVersion) {
    issues.push({ rule: "STALE_EVIDENCE_VERSION", severity: "error", message: `Report evidence version ${input.reportEvidenceVersion} is stale; finding is at ${input.evidenceVersion}.` });
  }
  issues.push(...advisoryIssues(report, wordCount));
  return { ok: issues.every((issue) => issue.severity !== "error"), wordCount, issues: Object.freeze(issues) };
}
