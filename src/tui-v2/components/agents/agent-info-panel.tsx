/** @jsxImportSource @opentui/react */

import { memo, useEffect, useState, type ReactNode } from "react";
import { TextAttributes, type MouseEvent } from "@opentui/core";
import { isLiveSubagentRun } from "../../../agent/subagents/attention.js";
import { AGENT_INFO_LABEL_WIDTH, agentInfoRows, agentInfoTitle } from "../../../ui-core/agents/agent-info.js";
import { AGENT_TONE_TOKEN, subagentTone } from "../../../ui-core/agents/agent-tone.js";
import type { AgentViews } from "../../../ui-core/agents/agent-views.js";
import { useActiveAgentRun } from "../../../ui-core/react/use-agent-views.js";
import { clipEndText } from "../../../ui-core/rendering/text-width.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { countRender } from "../../perf/render-counters.js";

const CHROME_COLUMNS = 4;

export interface AgentInfoPanelProps {
  readonly agents: AgentViews;
  readonly theme: Theme;
  readonly width: number;
  readonly expanded: boolean;
  readonly blockingOverlay: boolean;
  readonly unicode?: boolean | undefined;
}

function useSecondClock(enabled: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [enabled]);
  return now;
}

export const AgentInfoPanel = memo(function AgentInfoPanel(props: AgentInfoPanelProps): ReactNode {
  countRender("AgentInfoPanel");
  const { agents, theme, width, expanded, blockingOverlay, unicode = true } = props;
  const run = useActiveAgentRun(agents);
  const now = useSecondClock(expanded && !blockingOverlay && run !== undefined && isLiveSubagentRun(run));
  if (!run || blockingOverlay) return null;
  const tone = theme[AGENT_TONE_TOKEN[subagentTone(run)]];
  const inner = Math.max(1, width - CHROME_COLUMNS);
  const [collapsedMark, expandedMark] = unicode ? ["▸", "▾"] : [">", "v"];

  function toggle(event: MouseEvent): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    agents.toggleInfo();
  }

  return (
    <box
      id="agent-info"
      border
      borderStyle="rounded"
      onMouseDown={toggle}
      style={{ flexDirection: "column", width, flexShrink: 0, borderColor: tone, backgroundColor: theme.statusBackground, paddingLeft: 1, paddingRight: 1 }}
    >
      <text
        selectable={false}
        wrapMode="none"
        content={`${expanded ? expandedMark : collapsedMark} ${clipEndText(agentInfoTitle(run), inner - 2)}`}
        style={{ width: "100%", height: 1, fg: tone, attributes: TextAttributes.BOLD }}
      />
      {expanded ? agentInfoRows(run, now).map(({ label, value }) => (
        <text key={label} selectable={false} wrapMode="none" style={{ width: "100%", height: 1 }}>
          <span style={{ fg: theme.cyan }}>{label.padEnd(AGENT_INFO_LABEL_WIDTH)}</span>
          <span style={{ fg: theme.muted }}>{clipEndText(value, Math.max(1, inner - AGENT_INFO_LABEL_WIDTH))}</span>
        </text>
      )) : null}
    </box>
  );
});
