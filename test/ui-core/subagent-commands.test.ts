import { afterEach, describe, expect, it, vi } from "vitest";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import type { SubagentAssignment, SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import { buildDefaultCommandRegistry } from "../../src/app/commands/registry.js";
import type { AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { createSubagentPagerSource } from "../../src/ui-core/rendering/subagent-source.js";
import { createHarness } from "../classic/panels/harness.js";

const assignment: SubagentAssignment = {
  title: "Inspect tests",
  prompt: "Review the test coverage",
  cwd: process.cwd(),
  provider: "openai",
  model: "test-model",
};
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
});

function fixture() {
  vi.useFakeTimers();
  const workers = new Map<string, SubagentWorkerInput>();
  const manager = new SubagentManager("test-parent", {
    worker: (input) => new Promise<string>((resolve) => {
      workers.set(input.run.id, input);
      input.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
    }),
  });
  manager.setEnabled(true);
  let current = manager;
  const harness = createHarness();
  const sessionListeners = new Set<() => void>();
  const notice = vi.fn();
  const cancel = vi.fn();
  const commands = buildDefaultCommandRegistry();
  const lifecycle = {
    setOrchestrationEnabled: vi.fn((enabled: boolean) => current.setEnabled(enabled)),
    restartSubagent: vi.fn((id: string, prompt?: string) => { current.restart(id, prompt ? { prompt } : undefined); }),
    steerSubagent: vi.fn((id: string, prompt: string) => { current.steer(id, current.get(id)!.attempt, prompt); }),
    integrateSubagent: vi.fn(async (id: string, action: "apply" | "discard") => ({
      ...current.get(id)!, status: "completed" as const, mode: "implement" as const, integration: { status: action === "apply" ? "applied" as const : "discarded" as const, files: [] },
    })),
  } satisfies Pick<AppServices["session"], "setOrchestrationEnabled" | "restartSubagent" | "steerSubagent" | "integrateSubagent">;
  const services = {
    commands,
    overlay: harness.overlay,
    session: {
      ...lifecycle,
      get subagents() { return current; },
      getState: () => ({ running: true }),
      notice,
      cancel,
      subscribe(listener: () => void) {
        sessionListeners.add(listener);
        return () => sessionListeners.delete(listener);
      },
    },
  } as unknown as AppServices;
  attachCommandHandlers(services);
  cleanups.push(() => {
    harness.overlay.dispose();
    harness.panels.dispose();
    manager.dispose();
    current.dispose();
  });
  return {
    ...harness, ...lifecycle, manager, workers, notice, cancel, sessionListeners,
    dispatch: (line: string) => commands.dispatch(commands.parse(line)!),
    replaceSession() {
      current = new SubagentManager("next-parent");
      manager.dispose();
      for (const listener of sessionListeners) listener();
    },
  };
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(250);
}

describe("shared orchestration commands", () => {
  it("keeps picker filtering and selection and inspector search across timer ticks", async () => {
    const f = fixture();
    vi.setSystemTime(1000);
    f.manager.start(assignment);
    const second = f.manager.start({ ...assignment, title: "Inspect source", prompt: "Review source" });
    await vi.advanceTimersByTimeAsync(0);
    await f.dispatch("/subagents");
    f.press("Inspect", "Inspect");
    f.press("down");
    const picker = f.panels.getSnapshot().picker;
    expect(picker.query).toBe("Inspect");
    expect(picker.cursor).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.panels.getSnapshot().picker).toEqual(picker);
    f.press("enter");
    expect(f.overlay.getState()).toMatchObject({ kind: "pager", title: expect.stringContaining(second.title) });
    await vi.advanceTimersByTimeAsync(0);
    f.press("home");
    f.press("ctrl+r");
    f.press("Assignment", "Assignment");
    f.press("enter");
    const pager = f.panels.getSnapshot().pager;
    expect(pager.query).toBe("Assignment");
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.panels.getSnapshot().pagerBody).toContain("Elapsed 2.0s");
    expect(f.panels.getSnapshot().pager).toEqual(pager);
  });

  it("ticks picker and paused inspector time, freezes stopped durations, and cleans up on replacement", async () => {
    const f = fixture();
    vi.setSystemTime(10_000);
    const run = f.manager.start(assignment);
    await vi.advanceTimersByTimeAsync(0);
    await f.dispatch("/subagents");
    const description = (): string | undefined => {
      const state = f.overlay.getState();
      return state.kind === "picker" ? state.request.options.find((option) => option.value === run.id)?.description : undefined;
    };
    expect(description()).toContain("elapsed 0.0s");
    await vi.advanceTimersByTimeAsync(1000);
    expect(description()).toContain("elapsed 1.0s");
    f.overlay.selectPicker(run.id);
    await vi.advanceTimersByTimeAsync(0);
    f.press("l", "l");
    const paused = f.panels.getSnapshot().pager;
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.panels.getSnapshot().pagerBody).toContain("Elapsed 2.0s");
    expect(f.panels.getSnapshot().pager).toMatchObject({ follow: false, top: paused.top, caret: paused.caret });
    f.manager.stop(run.id);
    await flush();
    expect(f.panels.getSnapshot().pagerBody).toContain("Duration 2.0s");
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.panels.getSnapshot().pagerBody).toContain("Duration 2.0s");
    f.overlay.close();
    expect(description()).toContain("duration 2.0s");
    await f.dispatch(`/subagents restart ${run.id}`);
    await flush();
    expect(description()).toContain("elapsed");
    f.replaceSession();
    expect(f.overlay.getState().kind).toBe("none");
    expect(f.sessionListeners.size).toBe(0);
    await flush();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lists /orchestrator with model fallback configuration", () => {
    const command = buildDefaultCommandRegistry().get("orchestrator");
    expect(command?.name).toBe("orchestrator");
    expect(command?.description).toBe("show delegation status, configure subagent models and strategy, or turn subagents on/off");
    expect(command?.usage).toBe("[on|off|status|models|limit [1-6]|strategy [auto|peer|tiered]]");
  });

  it("lets the user control concurrency independently of delegation or model settings", async () => {
    const f = fixture();
    await f.dispatch("/orchestrator off");
    await f.dispatch("/orchestrator limit 1");
    expect(f.manager.capacity).toBe(1);
    expect(f.manager.enabled).toBe(false);
    await f.dispatch("/orchestrator limit 9");
    expect(f.notice).toHaveBeenLastCalledWith("warn", expect.stringContaining("1 to 6"));
    expect(f.manager.capacity).toBe(1);
    await f.dispatch("/orchestrator");
    f.overlay.selectPicker("limit");
    f.overlay.selectPicker("4");
    expect(f.manager.capacity).toBe(4);
    await f.dispatch("/orchestrator status");
    expect(f.notice).toHaveBeenLastCalledWith("info", expect.stringContaining("worker limit 4"));
  });

  it.each(["orchestration", "orchestrator", "orchastrator"])("/%s opens an orchestration picker whose toggle selection changes delegation", async (command) => {
    const f = fixture();
    await f.dispatch(`/${command}`);
    expect(f.manager.enabled).toBe(true);
    expect(f.notice).not.toHaveBeenCalled();
    const state = f.overlay.getState();
    expect(state.kind).toBe("picker");
    if (state.kind !== "picker") throw new Error("expected picker");
    expect(state.request.title).toBe("Orchestration · on");
    expect(state.request.options.map((option) => option.value)).toEqual(["on", "off", "models", "strategy", "limit"]);
    expect(state.request.options.every((option) => option.description)).toBe(true);
    expect(state.request.options.find((option) => option.value === "on")?.active).toBe(true);
    f.overlay.selectPicker("off");
    expect(f.overlay.getState().kind).toBe("none");
    expect(f.manager.enabled).toBe(false);
    expect(f.setOrchestrationEnabled).toHaveBeenLastCalledWith(false);
    expect(f.notice).toHaveBeenLastCalledWith("info", expect.stringContaining("Orchestration off"));
    await f.dispatch(`/${command}`);
    const reopened = f.overlay.getState();
    if (reopened.kind !== "picker") throw new Error("expected picker");
    expect(reopened.request.title).toBe("Orchestration · off");
    expect(reopened.request.options.find((option) => option.value === "off")?.active).toBe(true);
    f.overlay.selectPicker("on");
    expect(f.manager.enabled).toBe(true);
    expect(f.setOrchestrationEnabled).toHaveBeenLastCalledWith(true);
  });

  it("does not change delegation after dismissal or through a stale session picker", async () => {
    const f = fixture();
    await f.dispatch("/orchestrator");
    f.overlay.close();
    expect(f.manager.enabled).toBe(true);
    await f.dispatch("/orchestrator");
    f.replaceSession();
    f.overlay.selectPicker("off");
    expect(f.manager.enabled).toBe(false);
    expect(f.setOrchestrationEnabled).not.toHaveBeenCalled();
  });

  it("reports status without mutating, rejects invalid arguments, and gates restart", async () => {
    const f = fixture();
    await f.dispatch("/orchestration status");
    expect(f.manager.enabled).toBe(true);
    expect(f.notice).toHaveBeenLastCalledWith("info", expect.stringContaining("Orchestration on"));
    expect(f.setOrchestrationEnabled).not.toHaveBeenCalled();
    await f.dispatch("/orchestration invalid");
    expect(f.notice).toHaveBeenLastCalledWith("warn", expect.stringContaining("usage:"));
    await f.dispatch("/orchestration on");
    const run = f.manager.start(assignment);
    await flush();
    await f.dispatch("/orchestration");
    f.overlay.close();
    expect(f.manager.enabled).toBe(true);
    await f.dispatch("/orchestration off");
    expect(f.workers.get(run.id)!.signal.aborted).toBe(true);
    await f.dispatch(`/subagents restart ${run.id}`);
    expect(f.notice).toHaveBeenLastCalledWith("warn", expect.stringContaining("Orchestration is off"));
    expect(f.restartSubagent).not.toHaveBeenCalled();
    await flush();
    await f.dispatch("/orchestration on");
    await f.dispatch(`/subagents restart ${run.id}`);
    expect(f.manager.get(run.id)?.attempt).toBe(2);
    expect(f.restartSubagent).toHaveBeenCalledExactlyOnceWith(run.id);
    await f.dispatch(`/subagents stop ${run.id}`);
    await flush();
    expect(f.manager.get(run.id)?.status).toBe("stopped");
    await f.dispatch("/subagents missing");
    expect(f.notice).toHaveBeenLastCalledWith("warn", "Unknown subagent: missing");
    await f.dispatch("/subagents stop");
    expect(f.notice).toHaveBeenLastCalledWith("warn", expect.stringContaining("usage:"));
    expect(f.cancel).not.toHaveBeenCalled();
  });

  it("steers once without restarting and passes a directed follow-up after stopping", async () => {
    const f = fixture();
    const { id } = f.manager.start(assignment);
    await flush();
    await f.dispatch(`/subagents steer ${id}`);
    expect(f.notice).toHaveBeenLastCalledWith("warn", expect.stringContaining("steer id"));
    const direction = "Inspect only the public route";
    await f.dispatch(`/subagents steer ${id} ${direction}`);
    expect(f.notice).toHaveBeenLastCalledWith("info", expect.stringContaining("Direction queued"));
    expect(f.workers.get(id)?.takeDirection?.()).toBe(direction);
    expect(f.workers.get(id)?.takeDirection?.()).toBeUndefined();
    expect(f.manager.get(id)?.attempt).toBe(1);
    await f.dispatch(`/subagents stop ${id}`);
    await flush();
    await f.dispatch(`/subagents restart ${id} Report only the missing evidence`);
    await flush();
    expect(f.workers.get(id)?.followup).toMatchObject({ prompt: "Report only the missing evidence" });
    expect(f.manager.get(id)?.attempt).toBe(2);
  });

  it("switches live children through a retained picker and returns to main without cancellation", async () => {
    const f = fixture();
    await f.dispatch("/orchestration on");
    const first = f.manager.start(assignment);
    const second = f.manager.start({ ...assignment, title: "Inspect source", prompt: "Review the source implementation" });
    await flush();
    await f.dispatch("/subagents");
    expect(f.panels.getSnapshot().kind).toBe("picker");
    f.overlay.selectPicker(first.id);
    await flush();
    expect(f.panels.getSnapshot().pager.follow).toBe(true);
    f.workers.get(first.id)!.emit({ kind: "assistant", text: "first live finding" });
    await flush();
    expect(f.panels.getSnapshot().pagerBody).toContain("first live finding");
    f.press("l", "l");
    const pausedPosition = f.panels.getSnapshot().pager;
    f.workers.get(first.id)!.emit({ kind: "tool", text: 'Calling shell.exec: {"command":"inspect paused activity"}' });
    f.workers.get(first.id)!.emit({ kind: "tool", text: "Success: paused output" });
    await flush();
    expect(f.panels.getSnapshot().pagerBody).toContain("✓ Shell inspect paused activity");
    expect(f.panels.getSnapshot().pagerBody).toContain("✓ Shell inspect paused activity\n  └ paused output");
    expect(f.manager.get(first.id)?.events.some(event => event.text === "Success: paused output")).toBe(true);
    expect(f.panels.getSnapshot().pager).toMatchObject({
      follow: false,
      top: pausedPosition.top,
      caret: pausedPosition.caret,
    });
    f.press("l", "l");
    await flush();
    expect(f.panels.getSnapshot().pager.follow).toBe(true);
    f.overlay.close();
    expect(f.panels.getSnapshot().kind).toBe("picker");
    f.overlay.selectPicker(second.id);
    f.workers.get(second.id)!.emit({ kind: "assistant", text: "second live finding" });
    await flush();
    expect(f.panels.getSnapshot().pagerBody).toContain("second live finding");
    expect(f.panels.getSnapshot().pagerBody).not.toContain("first live finding");
    f.overlay.close();
    f.overlay.selectPicker("main");
    expect(f.overlay.getState().kind).toBe("none");
    expect(f.sessionListeners.size).toBe(0);
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.manager.get(first.id)?.status).toBe("running");
    expect(f.manager.get(second.id)?.status).toBe("running");
  });

  it("refreshes status on returning from a child and fences inspection on session replacement", async () => {
    const f = fixture();
    f.manager.setEnabled(true);
    const run = f.manager.start(assignment);
    await flush();
    await f.dispatch("/subagents");
    f.overlay.selectPicker(run.id);
    f.manager.stop(run.id);
    await flush();
    expect(f.panels.getSnapshot().pagerBody).toContain("stopped");
    expect(f.panels.getSnapshot().pager.follow).toBe(false);
    f.overlay.close();
    const picker = f.overlay.getState();
    expect(picker.kind).toBe("picker");
    if (picker.kind === "picker") {
      expect(picker.request.options.find((option) => option.value === run.id)?.description).toContain("stopped");
    }
    f.overlay.selectPicker(run.id);
    f.replaceSession();
    expect(f.overlay.getState().kind).toBe("none");
    expect(f.sessionListeners.size).toBe(0);
  });

  it("opens an empty picker and direct child views with complete cleanup", async () => {
    const f = fixture();
    await f.dispatch("/subagents");
    const state = f.overlay.getState();
    expect(state.kind === "picker" && state.request.options.map((o) => o.value)).toEqual(["main"]);
    f.overlay.close();
    f.manager.setEnabled(true);
    const run = f.manager.start(assignment);
    await f.dispatch(`/subagents ${run.id}`);
    expect(f.overlay.getState().kind).toBe("pager");
    f.overlay.close();
    expect(f.overlay.getState().kind).toBe("none");
    expect(f.sessionListeners.size).toBe(0);
  });

  it("throttles source events, reads updated tails, and removes subscriptions on disposal", async () => {
    const f = fixture();
    f.manager.setEnabled(true);
    const run = f.manager.start(assignment);
    await flush();
    const source = createSubagentPagerSource(f.manager, run.id, 1024);
    const changed = vi.fn();
    source.watch!(changed);
    const input = f.workers.get(run.id)!;
    for (let i = 0; i < 20; i++) input.emit({ kind: "assistant", text: `chunk ${i}\n`, append: true });
    await flush();
    expect(changed).toHaveBeenCalledTimes(1);
    expect((await source.readTail!()).body).toContain("chunk 19");
    source.dispose();
    input.emit({ kind: "assistant", text: "after disposal" });
    await flush();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(source.isGrowing!()).toBe(false);
  });

  it("sets the orchestration strategy and reports how auto resolves", async () => {
    const { getConfig } = await import("../../src/store/config.js");
    const f = fixture();
    await f.dispatch("/orchestrator strategy tiered");
    expect(getConfig().subagentStrategy).toBe("tiered");
    expect(f.notice).toHaveBeenLastCalledWith("info", expect.stringContaining("strategy tiered · tiered · set manually"));
    await f.dispatch("/orchestrator strategy auto");
    expect(getConfig().subagentStrategy).toBeUndefined();
    await f.dispatch("/orchestrator strategy fast");
    expect(f.notice).toHaveBeenLastCalledWith("warn", "usage: /orchestrator strategy [auto|peer|tiered]");
  });

  it("applies or discards held implementation changes from /subagents", async () => {
    const f = fixture();
    const run = f.manager.start(assignment);
    await f.dispatch(`/subagents apply ${run.id}`);
    await flush();
    expect(f.integrateSubagent).toHaveBeenCalledWith(run.id, "apply");
    expect(f.notice).toHaveBeenLastCalledWith("info", expect.stringContaining("merged 0 files"));
    await f.dispatch(`/subagents discard ${run.id}`);
    await flush();
    expect(f.integrateSubagent).toHaveBeenLastCalledWith(run.id, "discard");
    await f.dispatch("/subagents apply");
    expect(f.notice).toHaveBeenLastCalledWith("warn", "usage: /subagents apply|discard id");
  });
});
