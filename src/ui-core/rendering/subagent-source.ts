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
  const state = integration?.status === "failed" ? "integration failed" : "changes held";
  return integration?.status === "conflict" ? `conflict in ${tagCount(integration.conflicts?.length ?? 0, "file")}` : state;
}

function settledTagLabel(integration: NonNullable<SubagentRun["integration"]>): string {
  const files = tagCount(integration.files.length, "file");
  if (integration.status === "applied") return integration.markers?.length ? `merged ${files} · ${tagCount(integration.markers.length, "conflict marker file")}` : `merged ${files}`;
  const labels: Record<string, string> = {
    none: "no changes", discarded: "discarded", direct: `edited ${files} in place`,
    failed: "integration failed", held: "changes held", conflict: "conflict",
  };
  return labels[integration.status] ?? "changes held";
}

function implementRunTags(run: SubagentRun): readonly string[] {
  if (run.mode !== "implement") return [];
  if (isLiveSubagentRun(run)) return ["implement", run.workspace?.isolation === "worktree" ? "isolated" : run.workspace ? "in place" : "preparing"];
  if (subagentAwaitsIntegration(run)) return ["implement", heldTag(run.integration), "/subagents apply|discard"];
  if (!run.integration) return ["implement"];
  return ["implement", settledTagLabel(run.integration)];
}

export function subagentRunTags(run: SubagentRun): readonly string[] {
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
