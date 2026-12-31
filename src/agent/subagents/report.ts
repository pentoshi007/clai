import { SUBAGENT_LIMITS } from "../../store/subagents.js";
import type { SubagentMode } from "./types.js";

export const REPORT_SECTIONS: Readonly<Record<SubagentMode, readonly string[]>> = Object.freeze({
  research: Object.freeze(["findings", "evidence", "next steps", "coverage gaps"]),
  implement: Object.freeze(["summary", "changes", "verification", "handoff"]),
});

const CITATION = /(?:https?:\/\/\S+|[\w./-]+(?:(?::|#L?)|`?\s+lines?\s+)[1-9]\d*\b)/i;
const CHANGE_REFERENCE = /(?:[\w-]+\/)*[\w-]+\.[\w]+|(?:^|[\s`])(?:Dockerfile|Makefile|Containerfile|Gemfile|Rakefile|Procfile|Justfile|Vagrantfile|LICENSE|NOTICE|CODEOWNERS)(?=$|[\s`:.,;])|\b(?:[\w.-]+\/)+[\w.-]+|\bno (?:file )?changes\b/i;

function normalizeHeading(value: string): string {
  return value.trim().replace(/^[\s*_]+|[\s*_:]+$/g, "").toLowerCase();
}

function sections(text: string): Map<string, string> {
  return new Map(text.split(/^#{2,3} /m).slice(1).map((section) => {
    const line = section.indexOf("\n");
    return line < 0 ? [normalizeHeading(section), ""] : [normalizeHeading(section.slice(0, line)), section.slice(line + 1).trim()];
  }));
}

const STATUS_LINE = /^(?:\*\*|__)?Status:(?:\*\*|__)?[ \t]*(?:\*\*|__)?(completed?|partial)\b(?:[ \t]*[^\sA-Za-z0-9][^\r\n]*)?[ \t]*\r?\n/i;

export function subagentReportStatus(text: string, mode: SubagentMode = "research"): "completed" | "partial" | undefined {
  const status = STATUS_LINE.exec(text.trimStart())?.[1]?.toLowerCase();
  if (!status || Buffer.byteLength(text) > SUBAGENT_LIMITS.report) return undefined;
  const found = sections(text);
  if (!REPORT_SECTIONS[mode].every((heading) => found.get(heading))) return undefined;
  if (mode === "research" && status === "partial") return "partial";
  const supported = mode === "research" ? CITATION.test(found.get("evidence")!) : CHANGE_REFERENCE.test(found.get("changes")!);
  if (!supported) return undefined;
  return status === "partial" ? "partial" : "completed";
}
