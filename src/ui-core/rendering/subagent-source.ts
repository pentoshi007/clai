import type { SubagentManager } from "../../agent/subagents/manager.js";
import type { SubagentRun } from "../../agent/subagents/types.js";
import { isLiveSubagentRun, subagentAwaitsIntegration } from "../../agent/subagents/attention.js";
import { HACKER_ROLE_LABELS } from "../../agent/subagents/hacker-types.js";

export { isLiveSubagentRun, subagentAwaitsIntegration };

function hackerRunTags(run: SubagentRun): readonly string[] {
  return run.role ? [HACKER_ROLE_LABELS[run.role], ...(run.reviewState ? [run.reviewState] : [])] : [];
}

const tagCount = (value: number, noun: string): string => `${value} ${noun}${value === 1 ? "" : "s"}`;

function heldTag(integration: SubagentRun["integration"]): string {
  if (integration?.status === "conflict") return `conflict in ${tagCount(integration.conflicts?.length ?? 0, "file")}`;
  if (integration?.status === "failed") return "integration failed";
  return integration?.strays?.length ? `held · ${integration.strays.length} outside scope` : "changes held";
}

function revertedTag(integration: NonNullable<SubagentRun["integration"]>): string {
  return integration.conflicts?.length ? `reverted · ${integration.conflicts.length} kept` : "reverted";
}

function settledTags(run: SubagentRun, integration: NonNullable<SubagentRun["integration"]>): readonly string[] {
  const files = tagCount(integration.files.length, "file");
  const shared = run.workspace?.isolation === "shared";
  if (integration.status === "applied") return [integration.markers?.length ? `merged ${files} · ${tagCount(integration.markers.length, "conflict marker file")}` : `merged ${files}`];
  if (integration.status === "direct") return ["shared", integration.conflicts?.length ? `edited ${files} · ${integration.conflicts.length} kept` : `edited ${files}`];
  if (integration.status === "discarded") return [shared ? revertedTag(integration) : "discarded"];
  const labels: Record<string, string> = { none: "no changes", failed: "integration failed", held: "changes held", conflict: "conflict" };
  return [labels[integration.status] ?? "changes held"];
}

const claimedTag = (run: SubagentRun): readonly string[] => run.claims?.length ? [`+${run.claims.length} claimed`] : [];

function liveIsolation(run: SubagentRun): string {
  if (run.workspace?.isolation === "worktree") return "isolated";
  return run.workspace ? "shared" : "preparing";
}

function implementRunTags(run: SubagentRun): readonly string[] {
  if (run.mode !== "implement") return [];
  if (isLiveSubagentRun(run)) return ["implement", liveIsolation(run), ...claimedTag(run)];
  if (subagentAwaitsIntegration(run)) return ["implement", heldTag(run.integration), "/subagents apply|discard"];
  if (!run.integration) return ["implement"];
  return ["implement", ...settledTags(run, run.integration), ...claimedTag(run)];
}

export function subagentRunTags(run: SubagentRun, elsewherePid?: number): readonly string[] {
  if (elsewherePid !== undefined) return [...(run.mode === "implement" ? ["implement"] : []), `elsewhere · pid ${elsewherePid}`];
  const tags = run.role ? hackerRunTags(run) : implementRunTags(run);
  if (!run.inbox?.length) return tags;
  const state = run.queuedAt === undefined ? "unread" : `queued for attempt ${run.attempt + 1}`;
  return [...tags, `${tagCount(run.inbox.length, "message")} ${state}`];
}

export function watchSubagents(
  manager: Pick<SubagentManager, "subscribe">,
  onChange: () => void,
  live?: () => boolean,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;
  const syncClock = (): void => {
    if (live?.()) {
      if (clock !== undefined) return;
      clock = setInterval(() => {
        syncClock();
        if (clock !== undefined) onChange();
      }, 1000);
      clock.unref?.();
    } else if (clock !== undefined) {
      clearInterval(clock);
      clock = undefined;
    }
  };
  const unsubscribe = manager.subscribe(() => {
    syncClock();
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      onChange();
    }, 75);
    timer.unref?.();
  });
  syncClock();
  return () => {
    unsubscribe();
    if (timer) clearTimeout(timer);
    if (clock !== undefined) clearInterval(clock);
    timer = undefined;
    clock = undefined;
  };
}
