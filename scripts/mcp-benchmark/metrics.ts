import type { TokenUsage } from "../../src/types.js";
import type { McpToolMetadata } from "../../src/mcp/types.js";
import { searchTools } from "../../src/mcp/tool-search.js";
import { queries } from "./fixture.js";

export function retrieval(tools: McpToolMetadata[]) {
  const ranks = queries.map(([query, expected]) => {
    const terms = query.split(" ");
    const old = tools.filter(tool => {
      const text = `${tool.canonicalName} ${tool.wireName} ${tool.title ?? ""} ${tool.description}`.toLowerCase();
      return terms.every(term => text.includes(term));
    });
    const rank = (results: McpToolMetadata[]) => results.findIndex(tool => tool.toolName === expected) + 1 || null;
    return { query, expected, substring: rank(old), bm25: rank(searchTools(tools, query).matches) };
  });
  const scores = (["substring", "bm25"] as const).map(method => ({
    method, queries: ranks.length, top1: ranks.filter(row => row[method] === 1).length,
    top3: ranks.filter(row => (row[method] ?? Infinity) <= 3).length,
    mrr: ranks.reduce((sum, row) => sum + 1 / (row[method] ?? Infinity), 0) / ranks.length,
  }));
  return { scores, ranks };
}

export function usageCounters(usage: TokenUsage | undefined) {
  if (!usage?.exact || usage.promptTokensKnown === false || usage.promptTokensSource) return { input: null, cached: null };
  return { input: usage.promptTokens, cached: usage.cachedPromptTokens ?? null };
}

export type Sample = {
  task: string;
  variant: string;
  repetition: number;
  elapsedMs: number;
  correctSelection: boolean;
  success: boolean;
  discoveryCalls: number;
  argumentFailures: number;
  invalidCalls: number;
  toolCalls: number;
  programs: number;
  programFailures: number;
  rounds: ReturnType<typeof usageCounters>[];
};

function total(counts: (number | null)[]): number | null {
  return counts.every(count => count !== null) ? counts.reduce((sum, n) => sum + n, 0) : null;
}

export function summarize(samples: Sample[]) {
  return [...new Set(samples.map(row => row.variant))].map(variant => {
    const rows = samples.filter(row => row.variant === variant);
    const rounds = rows.flatMap(row => row.rounds);
    const reported = rounds.filter(round => round.cached !== null);
    const warm = rows.filter(row => row.repetition > 1).flatMap(row => row.rounds);
    return {
      variant, tasks: rows.length, correctSelections: rows.filter(row => row.correctSelection).length,
      completed: rows.filter(row => row.success).length, modelRequests: rounds.length,
      toolCalls: rows.reduce((sum, row) => sum + row.toolCalls, 0),
      programs: rows.reduce((sum, row) => sum + row.programs, 0),
      programFailures: rows.reduce((sum, row) => sum + row.programFailures, 0),
      discoveryCalls: rows.reduce((sum, row) => sum + row.discoveryCalls, 0),
      argumentFailures: rows.reduce((sum, row) => sum + row.argumentFailures, 0),
      invalidCalls: rows.reduce((sum, row) => sum + row.invalidCalls, 0),
      meanMs: Math.round(rows.reduce((sum, row) => sum + row.elapsedMs, 0) / rows.length),
      inputTokens: total(rounds.map(round => round.input)), cachedTokens: total(rounds.map(round => round.cached)),
      cacheReports: reported.length, cacheHits: reported.length ? reported.filter(round => round.cached! > 0).length : null,
      repeatCachedTokens: warm.length ? total(warm.map(round => round.cached)) : null,
    };
  });
}
