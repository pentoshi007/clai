import { SUBAGENT_LIMITS } from "../../store/subagents.js";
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

function sectionBody(found: ReadonlyMap<string, string>, name: string): string | undefined {
  return found.get(name) || [...found].find(([heading, body]) => body && heading.startsWith(`${name} `))?.[1];
}

const heading = (name: string): string => `## ${name[0]!.toUpperCase()}${name.slice(1)}`;

interface ReportCheck {
  readonly status?: "completed" | "partial" | undefined;
  readonly problem?: string | undefined;
}

function checkReport(text: string, mode: SubagentMode): ReportCheck {
  const verdict = STATUS_LINE.exec(text.trimStart())?.[1]?.toLowerCase();
  if (!verdict) return { problem: "The first line must be exactly Status: complete or Status: partial." };
  if (Buffer.byteLength(text) > SUBAGENT_LIMITS.report) return { problem: "The report is too large." };
  const found = sections(text);
  const missing = REPORT_SECTIONS[mode].filter((name) => !sectionBody(found, name));
  if (missing.length) return { problem: `Add non-empty sections: ${missing.map(heading).join(", ")}.` };
  const status = verdict === "partial" ? "partial" : "completed";
  if (mode === "research" && status === "partial") return { status };
  const support = SUPPORT[mode];
  return support.pattern.test(sectionBody(found, support.section)!) ? { status } : { problem: support.hint };
}

export function subagentReportStatus(text: string, mode: SubagentMode = "research"): "completed" | "partial" | undefined {
  return checkReport(text, mode).status;
}

export function subagentReportProblem(text: string, mode: SubagentMode = "research"): string | undefined {
  return checkReport(text, mode).problem;
}
