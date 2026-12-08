import { createHash } from "node:crypto";
import type { ToolCall, ToolResult } from "../../types.js";
import type { SubagentCheckpoint } from "./types.js";

export const RESEARCH_LIMITS = Object.freeze({
  explorationMs: 120_000,
  reportMs: 30_000,
  requests: 18,
  tools: 24,
  reportRequests: 2,
  reportTokens: 4096,
});

export class ResearchLimit extends Error {}

function stableKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, (value as Record<string, unknown>)[key]]));
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, stableKeys)).digest("hex");
}

function evidenceKey(tool: ToolCall, output: string): string {
  const lines = output.replaceAll("\r\n", "\n").split("\n").map((line) => line.trimEnd());
  const { path, paths, url, cwd, files } = tool.args;
  const filePaths = Array.isArray(files) ? files.map((file: unknown) =>
    file && typeof file === "object" && "path" in file ? file.path : undefined) : undefined;
  const source = path ?? paths ?? url ?? cwd ?? filePaths;
  const searchHits = tool.name === "shell.exec" && lines.every((line) => /^[^:]+:\d+:/.test(line));
  return fingerprint([tool.name, source, searchHits ? [...new Set(lines)].sort() : lines]);
}

function expire(controller: AbortController, ms: number, reason: string): ReturnType<typeof setTimeout> {
  return setTimeout(() => controller.abort(new ResearchLimit(reason)), ms);
}

export class ResearchBudget {
  private readonly exploration = new AbortController();
  private readonly report = new AbortController();
  private readonly exploreTimer = expire(this.exploration, RESEARCH_LIMITS.explorationMs, "research time limit reached");
  private reportTimer?: ReturnType<typeof setTimeout>;
  private requests = 0;
  private reportRequests = 0;
  private tools = 0;
  private readonly readCalls: Set<string>;
  private readonly evidence: Set<string>;

  constructor(retained?: SubagentCheckpoint["research"]) {
    this.readCalls = new Set(retained?.readCalls);
    this.evidence = new Set(retained?.evidence);
  }

  deadline(reporting: boolean): AbortSignal {
    if (!reporting) return this.exploration.signal;
    this.reportTimer ??= expire(this.report, RESEARCH_LIMITS.reportMs, "report time limit reached");
    return this.report.signal;
  }

  countRequest(reporting: boolean): void {
    if (reporting) {
      if (this.reportRequests++ >= RESEARCH_LIMITS.reportRequests) throw new ResearchLimit("report request limit reached");
    } else if (this.requests++ >= RESEARCH_LIMITS.requests) {
      throw new ResearchLimit("research request limit reached");
    }
  }

  countTool(): void {
    if (this.tools++ >= RESEARCH_LIMITS.tools) throw new ResearchLimit("research tool limit reached");
  }

  get hasEvidence(): boolean {
    return this.evidence.size > 0;
  }

  alreadyRead(tool: ToolCall): boolean {
    return this.readCalls.has(fingerprint(tool));
  }

  record(tool: ToolCall, result: ToolResult): "new" | "repeat" | "none" {
    if (!result.ok) return "none";
    this.readCalls.add(fingerprint(tool));
    const output = result.output.trim();
    if (!output || /^(?:Tool .+ completed successfully.*but produced no textual output\.|\(no output\))$/i.test(output)) return "none";
    const key = evidenceKey(tool, output);
    if (this.evidence.has(key)) return "repeat";
    this.evidence.add(key);
    return "new";
  }

  forgetEvidence(): void {
    this.readCalls.clear();
    this.evidence.clear();
  }

  checkpoint(): NonNullable<SubagentCheckpoint["research"]> {
    return { readCalls: [...this.readCalls].slice(-RESEARCH_LIMITS.tools), evidence: [...this.evidence].slice(-RESEARCH_LIMITS.tools * 2) };
  }

  close(): void {
    clearTimeout(this.exploreTimer);
    clearTimeout(this.reportTimer);
  }
}
