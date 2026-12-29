/** @jsxImportSource @opentui/react */

import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import { TextAttributes, type BoxRenderable, type MouseEvent } from "@opentui/core";
import { AGENT_RAIL_WIDTH, agentRailAction, agentRailWheel, layoutAgentRail, type AgentRailAction, type AgentRailRow } from "../../../ui-core/agents/agent-rail.js";
import { AGENT_TONE_TOKEN } from "../../../ui-core/agents/agent-tone.js";
import type { AgentViewSnapshot, AgentViews } from "../../../ui-core/agents/agent-views.js";
import { colorHex, type Theme } from "../../../ui-core/rendering/theme.js";
import { countRender } from "../../perf/render-counters.js";
import { bgColor } from "../../rendering/terminal-color.js";

export interface AgentRailProps {
  readonly agents: AgentViews;
  readonly tabs: AgentViewSnapshot["tabs"];
  readonly start: AgentViewSnapshot["railStart"];
  readonly theme: Theme;
  readonly unicode: boolean;
}

function RailRow({ row, theme }: { readonly row: AgentRailRow; readonly theme: Theme }): ReactNode {
  const { tab } = row;
  const tone = tab ? colorHex(theme[AGENT_TONE_TOKEN[tab.tone]]) : row.scrollTo === undefined ? theme.hint : theme.cyan;
  const closeTone = row.label ? theme.muted : tone;
  const raised = { bg: theme.chip, attributes: TextAttributes.BOLD };
  return (
    <>
      <span style={{ fg: theme.hint }}>{row.left}</span>
      {row.label ? <span style={{ fg: tone, ...(tab?.active ? raised : {}) }}>{row.label}</span> : null}
      {row.close ? <span style={{ fg: closeTone, ...(tab?.active || !row.label ? raised : {}) }}>{row.close}</span> : null}
      <span style={{ fg: theme.hint }}>{row.right}</span>
    </>
  );
}

export const AgentRail = memo(function AgentRail(props: AgentRailProps): ReactNode {
  countRender("AgentRail");
  const { agents, tabs, start, theme, unicode } = props;
  const box = useRef<BoxRenderable>(null);
  const [height, setHeight] = useState(0);
  const rail = useMemo(() => layoutAgentRail({ tabs, height, unicode, start }), [tabs, height, unicode, start]);

  function perform(event: MouseEvent, action: AgentRailAction | undefined): void {
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    agents.perform(action);
  }

  function press(event: MouseEvent): void {
    if (event.button !== 0 || !box.current) return;
    perform(event, agentRailAction(rail, event.y - box.current.y, event.x - box.current.x));
  }

  function wheel(event: MouseEvent): void {
    const direction = event.scroll?.direction;
    if (direction === "up" || direction === "down") perform(event, agentRailWheel(rail, direction));
  }

  return (
    <box
      id="agent-rail"
      ref={box}
      onSizeChange={() => setHeight(box.current?.height ?? 0)}
      onMouseDown={press}
      onMouseScroll={wheel}
      style={{ width: AGENT_RAIL_WIDTH, height: "100%", flexShrink: 0, position: "relative", overflow: "hidden", backgroundColor: bgColor(theme.background) }}
    >
      <text selectable={false} wrapMode="none" style={{ position: "absolute", top: 0, left: 0, width: AGENT_RAIL_WIDTH, height }}>
        {rail.rows.map((row, index) => (
          <span key={index}>
            <RailRow row={row} theme={theme} />
            {index < rail.rows.length - 1 ? "\n" : ""}
          </span>
        ))}
      </text>
    </box>
  );
});
