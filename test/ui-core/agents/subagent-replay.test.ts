import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../../../src/agent/events.js";
import { directionNotice, followupNotice } from "../../../src/agent/subagents/lifecycle-events.js";
import { messageToSubagent } from "../../../src/agent/subagents/mailbox.js";
import { settlementNotice } from "../../../src/agent/subagents/settlement.js";
import type { SubagentEvent, SubagentRun } from "../../../src/agent/subagents/types.js";
import type { LoggedSubagentEvent } from "../../../src/ui-core/agents/subagent-activity-log.js";
import { replaySubagentActivity } from "../../../src/ui-core/agents/subagent-replay.js";

const REPORT = "Status: complete\n\n## Findings\nFound it.";
const run: SubagentRun = {
  id: "child", parentSessionId: "parent", title: "Inspect", prompt: "Find the caller", context: "Routes moved", cwd: "/repo",
  provider: "openai", model: "test", attempt: 1, status: "completed", createdAt: 10, startedAt: 10, updatedAt: 90, events: [], report: REPORT,
};

const logged = (attempt: number, kind: SubagentEvent["kind"], text: string): LoggedSubagentEvent => ({ attempt, kind, text });

function replay(log: readonly LoggedSubagentEvent[], attempts: readonly SubagentRun[] = [run]): readonly AgentEvent[] {
  const last = attempts.at(-1)!;
  return replaySubagentActivity(last, log, last.attempt, (attempt) => attempts.find((entry) => entry.attempt === attempt)).map(({ event }) => event);
}

describe("subagent replay", () => {
  it("rebuilds the prompt, tool cards, messages and outcome of a saved run", () => {
    const events = replay([
      logged(1, "assistant", "Reading the manifest."),
      logged(1, "tool", 'Calling fs.read: {"path":"package.json"}'),
      logged(1, "tool", "Success: 1: {}"),
      logged(1, "tool", 'Calling fs.write: {"path":"/etc/hosts","content":"x"}'),
      logged(1, "tool", "Error: Write denied: outside scope"),
      logged(1, "notice", directionNotice(messageToSubagent({ text: "Check the lockfile", from: "user" }))),
      logged(1, "assistant", REPORT),
      logged(1, "notice", settlementNotice(run)),
    ]);
    expect(events.map((event) => event.type)).toEqual([
      "turn-start", "assistant-message", "tool-call", "tool-start", "tool-result", "tool-output",
      "tool-call", "tool-start", "tool-blocked", "user-steer", "assistant-message", "turn-end",
    ]);
    expect(events[0]).toMatchObject({ prompt: "Find the caller\n\nContext:\nRoutes moved" });
    expect(events.find((event) => event.type === "user-steer")).toEqual({ type: "user-steer", text: "Check the lockfile" });
    expect(events.at(-1)).toMatchObject({ outcome: { status: "succeeded" }, finalAnswer: REPORT });
  });

  it("shows each follow-up as its own prompt and settles attempts that saved no outcome", () => {
    const stopped: SubagentRun = { ...run, attempt: 2, status: "stopped", report: undefined, error: "Stopped by user" };
    const events = replay([
      logged(1, "notice", settlementNotice(run)),
      logged(2, "notice", followupNotice(2, { prompt: "Check the styles", from: "user" })),
      logged(2, "assistant", "Looking at the styles."),
    ], [run, stopped]);
    expect(events.filter((event) => event.type === "turn-start").map((event) => event.type === "turn-start" && event.prompt))
      .toEqual(["Find the caller\n\nContext:\nRoutes moved", "Check the styles"]);
    expect(events.at(-1)).toEqual({ type: "turn-aborted", notice: "Stopped by user" });
  });

  it("does not repeat the original prompt when an attempt merely resumes", () => {
    const resumed: SubagentRun = { ...run, attempt: 2, recovery: "history" };
    const starts = replay([], [run, resumed]).filter((event) => event.type === "turn-start");
    expect(starts).toHaveLength(2);
    expect(starts[1]).toMatchObject({ displayPrompt: null });
  });
});

it("places replayed compaction before the terminal event and keeps terminal timestamp last", () => {
  const compactedRun: SubagentRun = {
    ...run,
    compaction: { attempt: 1, summary: "Worker memory", beforeTokens: 800, afterTokens: 200 },
  };
  const log = [
    logged(1, "assistant", "Working before compaction."),
    logged(1, "notice", settlementNotice(compactedRun)),
  ];
  const activities = replaySubagentActivity(compactedRun, log, 1, () => compactedRun);
  const types = activities.map(({ event }) => event.type);
  const compactedAt = types.indexOf("compacted");
  const endAt = types.lastIndexOf("turn-end");
  expect(compactedAt).toBeGreaterThan(0);
  expect(endAt).toBe(types.length - 1);
  expect(compactedAt).toBeLessThan(endAt);
  expect(activities[compactedAt]).toMatchObject({ timestamp: compactedRun.startedAt, event: { summary: "Worker memory" } });
  expect(activities.at(-1)?.timestamp).toBe(compactedRun.updatedAt);
});
