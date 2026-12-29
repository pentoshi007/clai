import type { SubagentManager } from "../../agent/subagents/manager.js";
import type { SubagentRun } from "../../agent/subagents/types.js";
import { isLiveSubagentRun, subagentAwaitsIntegration } from "../../agent/subagents/attention.js";

export { isLiveSubagentRun, subagentAwaitsIntegration };

export function subagentRunTags(run: SubagentRun): readonly string[] {
  if (run.mode !== "implement") return [];
  const integration = run.integration;
  const count = (value: number, noun: string): string => `${value} ${noun}${value === 1 ? "" : "s"}`;
  if (isLiveSubagentRun(run)) return ["implement", run.workspace?.isolation === "worktree" ? "isolated" : run.workspace ? "in place" : "preparing"];
  if (subagentAwaitsIntegration(run)) {
    const state = integration?.status === "failed" ? "integration failed" : "changes held";
    const label = integration?.status === "conflict" ? `conflict in ${count(integration.conflicts?.length ?? 0, "file")}` : state;
    return ["implement", label, "/subagents apply|discard"];
  }
  if (!integration) return ["implement"];
  const files = count(integration.files.length, "file");
  const label = {
    applied: integration.markers?.length ? `merged ${files} · ${count(integration.markers.length, "conflict marker file")}` : `merged ${files}`,
    none: "no changes",
    discarded: "discarded",
    direct: `edited ${files} in place`,
    failed: "integration failed",
    held: "changes held",
    conflict: "conflict",
  }[integration.status];
  return ["implement", label];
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
