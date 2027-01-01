import { describe, expect, it } from "vitest";
import { AGENT_RAIL_WIDTH, agentRailAction, agentRailWheel, agentRailWidth, layoutAgentRail, type AgentRail } from "../../../src/ui-core/agents/agent-rail.js";
import type { AgentTab } from "../../../src/ui-core/agents/agent-views.js";
import type { RailGraphics } from "../../../src/ui-core/agents/rail-graphics.js";
import { closeRow, labelRow } from "./rail-rows.js";

const RULE = "───";

const main: AgentTab = { id: "main", label: "main", shortLabel: "m", tone: "idle", active: false, closable: false };
const sub = (index: number, active = false): AgentTab =>
  ({ id: `child-${index}`, label: `sub-${index}`, shortLabel: String(index), tone: "active", active, closable: true });
const fleet = (count: number, active?: number): readonly AgentTab[] =>
  [main, ...Array.from({ length: count }, (_, index) => sub(index + 1, index + 1 === active))];
const layout = (tabs: readonly AgentTab[], height: number, start?: number): AgentRail =>
  layoutAgentRail({ tabs, height, unicode: true, start });
const cells = ({ rows }: AgentRail): readonly string[] => rows.map((row) => (row.label + row.close).trim());
const listed = ({ rows }: AgentRail): readonly string[] => rows.flatMap((row) => (row.tab?.closable ? [row.tab.id] : []));

describe("agent rail", () => {
  it("appears only when there is another agent to show and room for it", () => {
    expect(agentRailWidth([main], 120)).toBe(0);
    expect(agentRailWidth(fleet(1), 120)).toBe(AGENT_RAIL_WIDTH);
    expect(agentRailWidth(fleet(1), 30)).toBe(0);
  });

  it("boxes stacked labels with a close button on every agent but main", () => {
    expect(cells(layout(fleet(1), 12))).toEqual([..."main", RULE, ..."sub1", "✖", RULE, ""]);
    expect(cells(layoutAgentRail({ tabs: fleet(1), height: 11, unicode: false }))).toEqual([..."main", "---", ..."sub1", "X", "---"]);
  });

  it("starts the first tab on the top row", () => {
    for (const [count, height] of [[1, 30], [12, 45], [21, 30], [21, 12], [21, 3]] as const) {
      expect(layout(fleet(count), height).rows[0]?.tab?.id).toBe("main");
    }
  });

  it("pads stacked labels when the rail has room", () => {
    expect(cells(layout(fleet(1), 15))).toEqual(["", ..."main", "", RULE, "", ..."sub1", "", "✖", RULE]);
  });

  it("draws each tab as its picture when the terminal can show images", () => {
    const graphics: RailGraphics = {
      label: ({ label }) => ({ color: "#000001", cells: [`<${label}>`, "<>"] }),
      close: () => ({ color: "#000002", cells: ["<x>"] }),
    };
    const rail = layoutAgentRail({ tabs: fleet(1), height: 12, unicode: true, graphics });
    expect(cells(rail).slice(0, 8)).toEqual(["<main>", "<>", RULE, "<sub-1>", "<>", "<x>", RULE, ""]);
    expect(rail.rows.map((row) => row.color).slice(0, 6)).toEqual(["#000001", "#000001", undefined, "#000001", "#000001", "#000002"]);
    expect(agentRailAction(rail, 4, 2)).toMatchObject({ kind: "activate", id: "child-1" });
    expect(agentRailAction(rail, 5, 2)).toMatchObject({ kind: "close", id: "child-1" });
    const crowded = layoutAgentRail({ tabs: fleet(3), height: 13, unicode: true, graphics });
    expect(cells(crowded).slice(2, 6)).toEqual([RULE, "1", "<x>", RULE]);
  });

  it("keeps every row as wide as the rail in every layout", () => {
    for (const [count, height] of [[1, 30], [12, 60], [12, 45], [21, 30], [21, 12], [21, 3], [120, 60], [130, 20]] as const) {
      const { rows } = layout(fleet(count), height);
      expect(rows).toHaveLength(height);
      for (const row of rows) expect(row.left + row.label + row.close).toHaveLength(AGENT_RAIL_WIDTH);
    }
  });

  it("runs the tab separators out to the screen edge", () => {
    const { rows } = layout(fleet(1), 12);
    expect(rows.map((row) => row.left + row.label + row.close)).toEqual([
      "│ m ", "│ a ", "│ i ", "│ n ", "├───", "│ s ", "│ u ", "│ b ", "│ 1 ", "│ ✖ ", "├───", "│   ",
    ]);
    expect(rows[4]).toEqual({ left: "├", label: "───", close: "" });
  });

  it("fits three digit numbers by giving up the left border", () => {
    expect(layout(fleet(130, 1), 20).rows.at(-1)).toMatchObject({ left: "", label: "▼117" });
    const rail = layout(fleet(120, 110), 20);
    const row = cells(rail).indexOf("110✖");
    expect(rail.rows[row]).toMatchObject({ left: "", label: "110", close: "✖" });
    expect(agentRailAction(rail, row, 2)).toMatchObject({ kind: "activate", id: "child-110" });
    expect(agentRailAction(rail, row, AGENT_RAIL_WIDTH - 1)).toMatchObject({ kind: "close", id: "child-110" });
  });

  it("shortens labels to numbers, then to one row per agent, before hiding any", () => {
    expect(cells(layout(fleet(3), 14))).toEqual([..."main", RULE, "1", "✖", RULE, "2", "✖", RULE, "3", "✖", RULE]);
    const list = layout(fleet(21), 30);
    expect(listed(list)).toHaveLength(21);
    expect(cells(list).slice(5, 7)).toEqual(["1✖", "2✖"]);
    expect(list.lastStart).toBe(0);
    expect(agentRailWheel(list, "down")).toBeUndefined();
  });

  it("activates from the label, closes from the button and ignores the gaps", () => {
    const rail = layout(fleet(1), 12);
    const text = cells(rail);
    expect(agentRailAction(rail, labelRow(text, "main"), 2)).toMatchObject({ kind: "activate", id: "main" });
    expect(agentRailAction(rail, labelRow(text, "sub-1"), 2)).toMatchObject({ kind: "activate", id: "child-1" });
    for (const column of [0, 2, AGENT_RAIL_WIDTH - 1]) {
      expect(agentRailAction(rail, closeRow(text, "sub-1"), column)).toMatchObject({ kind: "close", id: "child-1" });
    }
    expect(agentRailAction(rail, labelRow(text, "sub-1") - 1, 2)).toBeUndefined();
    expect(agentRailAction(rail, 11, 2)).toBeUndefined();
    expect(agentRailAction(rail, labelRow(text, "sub-1"), AGENT_RAIL_WIDTH)).toBeUndefined();
    expect(agentRailAction(rail, -1, 2)).toBeUndefined();
  });

  it("scrolls a list that does not fit and says how many agents are hidden", () => {
    const top = layout(fleet(21), 19);
    expect(top).toMatchObject({ start: 0, lastStart: 9 });
    expect(cells(top)[5]).toBe("");
    expect(cells(top).at(-1)).toBe("▼ 9");
    expect(agentRailAction(top, 5, 2)).toBeUndefined();
    expect(agentRailAction(top, 18, 2)).toEqual({ kind: "scroll", start: 9 });
    expect(agentRailWheel(top, "up")).toEqual({ kind: "scroll", start: 0 });
    expect(agentRailWheel(top, "down")).toEqual({ kind: "scroll", start: 1 });

    const end = layout(fleet(21), 19, 99);
    expect(end.start).toBe(9);
    expect(cells(end)[5]).toBe("▲ 9");
    expect(listed(end).at(-1)).toBe("child-21");
    expect(agentRailAction(end, 6, 1)).toEqual({ kind: "activate", id: "child-10", start: 9 });
    expect(agentRailAction(end, 6, AGENT_RAIL_WIDTH - 1)).toEqual({ kind: "close", id: "child-10", start: 9 });
  });

  it("keeps the active agent in view until the list is scrolled", () => {
    expect(listed(layout(fleet(21, 15), 20))).toContain("child-15");
    expect(listed(layout(fleet(21, 15), 20, 0))).not.toContain("child-15");
  });

  it("stays usable in a very short terminal", () => {
    const rail = layout(fleet(9, 9), 5);
    expect(cells(rail)).toEqual(["m", "▲ 7", "8✖", "9✖", ""]);
    expect(layout(fleet(9), 0).rows).toEqual([]);
  });
});
