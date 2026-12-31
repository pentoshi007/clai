import type { OrchestrationPhase, OrchestrationState } from "./hacker-types.js";
import type { SubagentRun } from "./types.js";

export interface CacheAggregate {
  readonly promptTokens: number;
  readonly cachedPromptTokens: number;
  readonly hitRatio: number;
}

export interface CacheObservation {
  readonly role?: string | undefined;
  readonly phase?: string | undefined;
  readonly promptTokens?: number | undefined;
  readonly cacheReadTokens?: number | undefined;
  readonly hitRatio?: number | undefined;
}

export interface EngagementSummary {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly phase: OrchestrationPhase;
  readonly findings: {
    readonly total: number;
    readonly confirmed: number;
    readonly merged: number;
    readonly rejected: number;
    readonly pending: number;
  };
  readonly reviewerRounds: number;
  readonly reconRevisions: number;
  readonly coverageEpoch: number;
  readonly cacheByRole: Readonly<Record<string, CacheAggregate>>;
  readonly cacheByPhase: Readonly<Record<string, CacheAggregate>>;
  readonly toolCalls: number;
  readonly children: number;
}

function aggregate(
  observations: readonly CacheObservation[],
  keyOf: (observation: CacheObservation) => string | undefined,
): Readonly<Record<string, CacheAggregate>> {
  const totals = new Map<string, { prompt: number; cached: number }>();
  for (const observation of observations) {
    const key = keyOf(observation);
    if (!key) continue;
    const current = totals.get(key) ?? { prompt: 0, cached: 0 };
    totals.set(key, {
      prompt: current.prompt + (observation.promptTokens ?? 0),
      cached: current.cached + (observation.cacheReadTokens ?? 0),
    });
  }
  return Object.freeze(Object.fromEntries([...totals].map(([key, value]) => [key, Object.freeze({
    promptTokens: value.prompt,
    cachedPromptTokens: value.cached,
    hitRatio: value.prompt > 0 ? Number((value.cached / value.prompt).toFixed(4)) : 0,
  })])));
}

function verdictCount(findings: OrchestrationState["findings"], verdict: string): number {
  return findings.filter((finding) => finding.validationVerdict === verdict).length;
}

export function buildEngagementSummary(input: {
  readonly state: OrchestrationState;
  readonly runs: readonly SubagentRun[];
  readonly cache?: readonly CacheObservation[] | undefined;
}): EngagementSummary {
  const findings = input.state.findings;
  const cache = input.cache ?? [];
  return Object.freeze({
    schemaVersion: 1,
    generatedAt: Date.now(),
    phase: input.state.phase,
    findings: Object.freeze({
      total: findings.length,
      confirmed: verdictCount(findings, "PASS"),
      merged: verdictCount(findings, "MERGED"),
      rejected: verdictCount(findings, "REJECTED"),
      pending: findings.filter((finding) => !finding.validationVerdict || finding.validationVerdict === "NEEDS-EVIDENCE").length,
    }),
    reviewerRounds: input.state.reviewerRounds,
    reconRevisions: input.state.reconRevisions,
    coverageEpoch: input.state.coverageEpoch,
    cacheByRole: aggregate(cache, (observation) => observation.role),
    cacheByPhase: aggregate(cache, (observation) => observation.phase ?? input.state.phase),
    toolCalls: input.runs.reduce((sum, run) => sum + run.events.filter((event) => event.kind === "tool" && event.text.startsWith("Calling ")).length, 0),
    children: input.runs.length,
  });
}
