import type { SubagentRun } from "./types.js";

export const isLiveSubagentRun = (run: SubagentRun): boolean => run.status === "running" || run.status === "stopping";

export function readySubagentRun(runs: readonly SubagentRun[], waitForQueue = true): SubagentRun | undefined {
  const finished = (run: SubagentRun): boolean => !isLiveSubagentRun(run) && (!waitForQueue || run.queuedAt === undefined);
  return runs.find((run) => finished(run) && !run.resultAcknowledged)
    ?? runs.find((run) => Boolean(run.outbox?.length))
    ?? (runs.every(finished) ? runs[0] : undefined);
}

export function subagentAwaitsIntegration(run: SubagentRun): boolean {
  if (run.mode !== "implement" || isLiveSubagentRun(run) || run.workspace?.isolation !== "worktree") return false;
  return !run.integration || run.integration.status === "held" || run.integration.status === "conflict" || run.integration.status === "failed";
}

export function needsSubagentAttention(run: SubagentRun): boolean {
  return !run.resultAcknowledged || isLiveSubagentRun(run) || run.queuedAt !== undefined || run.status === "paused" || Boolean(run.outbox?.length) || subagentAwaitsIntegration(run);
}

export function awaitsPauseDecision(run: SubagentRun): boolean {
  return run.status === "paused" && run.pause?.reason !== "requested";
}
