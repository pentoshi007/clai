import { describe, expect, it } from "vitest";
import { CancelCoordinator } from "../../src/app/controllers/cancel-coordinator.js";
import { CancelLadder, type CancelLadderNotice } from "../../src/classic/input/cancel-ladder.js";
import { escapeCancellationAction } from "../../src/tui-v2/input/escape-cancellation.js";
import { ESC_SAME_PRESS_MS } from "../../src/ui-core/actions/cancel-timing.js";

function setup(options: { running?: boolean; subagents?: readonly string[] } = {}) {
  let running = options.running === true;
  const runs = (options.subagents ?? []).map((status, index) => ({ id: `child-${index}`, status }));
  const stopped: string[] = [];
  const coordinator = new CancelCoordinator({
    session: {
      subagents: {
        list: () => runs,
        stop: (id: string) => {
          stopped.push(id);
          const run = runs.find((entry) => entry.id === id);
          if (run) run.status = "stopping";
        },
      },
      getState: () => ({ running, compacting: false, queued: [] }),
      abort: () => { running = false; },
      cancelAll: async () => ({ ok: true, output: "" }),
    },
    sessionId: () => "s1",
    jobs: { running: () => [], pendingNotifications: () => [] },
    interruptible: { hasWork: () => false, cancelAll: () => 0 },
  });
  let now = 10_000;
  const notices: CancelLadderNotice[] = [];
  const ladder = new CancelLadder({
    coordinator,
    overlay: { cancelBlockingPrompt: () => false },
    notify: (notice) => notices.push(notice),
    requestExit: () => undefined,
    now: () => now,
  });
  const advance = (ms: number) => { now += ms; };
  return { coordinator, ladder, stopped, notices, advance, isRunning: () => running };
}

describe("stopping subagents", () => {
  it("stops only running subagents and reports how many", () => {
    const { coordinator, stopped } = setup({ subagents: ["running", "completed", "running"] });
    expect(coordinator.runningSubagents()).toBe(2);
    expect(coordinator.stopSubagents()).toBe(2);
    expect(stopped).toEqual(["child-0", "child-2"]);
    expect(coordinator.runningSubagents()).toBe(0);
  });

  it("stops the main agent first, then one more esc stops the subagents (classic)", () => {
    const { ladder, stopped, notices, advance, isRunning } = setup({ running: true, subagents: ["running"] });
    ladder.escape(false);
    advance(ESC_SAME_PRESS_MS + 1);
    ladder.escape(false);
    expect(isRunning()).toBe(false);
    expect(stopped).toEqual([]);
    advance(ESC_SAME_PRESS_MS + 1);
    ladder.escape(false);
    expect(stopped).toEqual(["child-0"]);
    expect(notices.at(-1)?.text).toBe("Stopped 1 subagent");
  });

  it("does not stop subagents when the esc dismissed something", () => {
    const { ladder, stopped } = setup({ subagents: ["running"] });
    ladder.escape(true);
    expect(stopped).toEqual([]);
  });

  it("chooses the same step in OpenTUI", () => {
    expect(escapeCancellationAction({ dismissed: false, doublePress: false, hasForegroundWork: true, hasRunningSubagents: true })).toBe("arm");
    expect(escapeCancellationAction({ dismissed: false, doublePress: true, hasForegroundWork: true, hasRunningSubagents: true })).toBe("cancel-foreground");
    expect(escapeCancellationAction({ dismissed: false, doublePress: false, hasForegroundWork: false, hasRunningSubagents: true })).toBe("stop-subagents");
    expect(escapeCancellationAction({ dismissed: true, doublePress: false, hasForegroundWork: false, hasRunningSubagents: true })).toBe("dismiss");
    expect(escapeCancellationAction({ dismissed: false, doublePress: false, hasForegroundWork: false })).toBe("none");
  });
});
