import { useCallback, useSyncExternalStore } from "react";
import type { SubagentRun } from "../../agent/subagents/types.js";
import type { AgentViews, AgentViewSnapshot } from "../agents/agent-views.js";

export function useAgentViews(agents: AgentViews): AgentViewSnapshot {
  return useSyncExternalStore(agents.subscribe, agents.getSnapshot, agents.getSnapshot);
}

export function useActiveAgentRun(agents: AgentViews): SubagentRun | undefined {
  const subscribe = useCallback((listener: () => void) => {
    const disposers = [agents.subscribe(listener), agents.main.session.subscribe(listener)];
    return () => { for (const dispose of disposers) dispose(); };
  }, [agents]);
  const getSnapshot = useCallback(() => agents.activeRun(), [agents]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
