import { SUBAGENT_LIMITS } from "../../store/subagents.js";
import { HACKER_REPORT_SECTIONS, type HackerSubagentRole, type ValidationVerdict } from "./hacker-types.js";
import type { SubagentMode } from "./types.js";

export const REPORT_SECTIONS: Readonly<Record<SubagentMode, readonly string[]>> = Object.freeze({
  research: Object.freeze(["findings", "evidence", "next steps", "coverage gaps"]),
  implement: Object.freeze(["summary", "changes", "verification", "handoff"]),
});

const CITATION = /(?:https?:\/\/\S+|[\w./-]+(?:(?::|#L?)|`?\s+lines?\s+)[1-9]\d*\b)/i;
const CHANGE_REFERENCE = /(?:[\w-]+\/)*[\w-]+\.[\w]+|(?:^|[\s`])(?:Dockerfile|Makefile|Containerfile|Gemfile|Rakefile|Procfile|Justfile|Vagrantfile|LICENSE|NOTICE|CODEOWNERS)(?=$|[\s`:.,;])|\b(?:[\w.-]+\/)+[\w.-]+|\bno (?:file )?changes\b/i;
const STATUS_LINE = /^(?:\*\*|__)?Status:(?:\*\*|__)?[ \t]*(?:\*\*|__)?(completed?|partial)\b(?:[ \t]*[^\sA-Za-z0-9][^\r\n]*)?[ \t]*\r?\n/i;

const SUPPORT: Readonly<Record<SubagentMode, { section: string; pattern: RegExp; hint: string }>> = {
  research: { section: "evidence", pattern: CITATION, hint: "The ## Evidence section needs a file:line or URL citation." },
  implement: { section: "changes", pattern: CHANGE_REFERENCE, hint: "The ## Changes section must list each changed file path, or say No changes." },
};

function normalizeHeading(value: string): string {
  return value.trim().replace(/^[\s*_]+|[\s*_:]+$/g, "").toLowerCase();
}

function sections(text: string): Map<string, string> {
  return new Map(text.split(/^#{2,3} /m).slice(1).map((section) => {
    const line = section.indexOf("\n");
    return line < 0 ? [normalizeHeading(section), ""] : [normalizeHeading(section.slice(0, line)), section.slice(line + 1).trim()];
  }));
}

function roleSections(text: string): Map<string, string> {
  const normalize = (value: string): string => normalizeHeading(value.replace(/[_-]+/g, " "));
  return new Map(text.split(/^#{1,4}[ \t]+/m).slice(1).map((section) => {
    const line = section.indexOf("\n");
    return line < 0 ? [normalize(section), ""] : [normalize(section.slice(0, line)), section.slice(line + 1).trim()];
  }));
}

function sectionBody(found: ReadonlyMap<string, string>, name: string): string | undefined {
  return found.get(name) || [...found].find(([heading, body]) => body && heading.startsWith(`${name} `))?.[1];
}

export function validatorVerdict(text: string): ValidationVerdict | undefined {
  const body = sectionBody(roleSections(text), "verdict")?.trimStart() ?? text.trimStart();
  const match = /^(?:\*\*)?(PASS|REJECTED|NEEDS-EVIDENCE|MERGED)\b/i.exec(body);
  const key = match?.[1]?.toUpperCase();
  return key === "PASS" || key === "REJECTED" || key === "NEEDS-EVIDENCE" || key === "MERGED" ? key : undefined;
}

const heading = (name: string): string => `## ${name[0]!.toUpperCase()}${name.slice(1)}`;

interface ReportCheck {
  readonly status?: "completed" | "partial" | undefined;
  readonly problem?: string | undefined;
}

function devSupportProblem(text: string, mode: SubagentMode, status: "completed" | "partial", found: ReadonlyMap<string, string>): string | undefined {
  if (mode === "research" && status === "partial") return undefined;
  const support = SUPPORT[mode];
  return support.pattern.test(sectionBody(found, support.section)!) ? undefined : support.hint;
}

function checkReport(text: string, mode: SubagentMode, role?: HackerSubagentRole): ReportCheck {
  const verdict = STATUS_LINE.exec(text.trimStart())?.[1]?.toLowerCase();
  if (!verdict) return { problem: "The first line must be exactly Status: complete or Status: partial." };
  if (Buffer.byteLength(text) > SUBAGENT_LIMITS.report) return { problem: "The report is too large." };
  const found = role ? roleSections(text) : sections(text);
  const required = role ? HACKER_REPORT_SECTIONS[role] : REPORT_SECTIONS[mode];
  const missing = required.filter((name) => !sectionBody(found, name));
  if (missing.length) return { problem: `Add non-empty sections: ${missing.map(heading).join(", ")}.` };
  const status = verdict === "partial" ? "partial" : "completed";
  if (role) return { status };
  const problem = devSupportProblem(text, mode, status, found);
  return problem ? { problem } : { status };
}

export function subagentReportStatus(text: string, mode: SubagentMode = "research", role?: HackerSubagentRole): "completed" | "partial" | undefined {
  return checkReport(text, mode, role).status;
}

export function subagentReportProblem(text: string, mode: SubagentMode = "research", role?: HackerSubagentRole): string | undefined {
  return checkReport(text, mode, role).problem;
}
