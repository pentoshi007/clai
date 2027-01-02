import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createSubagentProject } from "../helpers/subagent-project.js";
import { ElsewhereRuns } from "../../src/agent/subagents/elsewhere-runs.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import type { SubagentAssignment, SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import { buildDefaultCommandRegistry } from "../../src/app/commands/registry.js";
import type { AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { AgentViews } from "../../src/ui-core/agents/agent-views.js";
import { SubagentFeeds } from "../../src/ui-core/agents/subagent-feeds.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { createHarness } from "../classic/panels/harness.js";

const project = createSubagentProject();
afterAll(project.dispose);

const assignment: SubagentAssignment = {
  title: "Inspect tests",
  prompt: "Review the test coverage",
  cwd: project.cwd,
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
    messageSubagent: vi.fn((id: string, text: string) => { current.send(id, { text, from: "user" }); }),
    pauseSubagent: vi.fn((id: string) => { current.pause(id); }),
    stopSubagent: vi.fn((id: string) => current.stop(id, undefined, "user")),
    restartSubagent: vi.fn((id: string) => { current.restart(id); }),
    integrateSubagent: vi.fn(async (id: string, action: "apply" | "discard") => ({
      ...current.get(id)!, status: "completed" as const, mode: "implement" as const, integration: { status: action === "apply" ? "applied" as const : "discarded" as const, files: [] },
    })),
  } satisfies Partial<AppServices["session"]>;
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
    ports: { jobs: { running: () => [] } },
  } as unknown as AppServices;
  const feeds = new SubagentFeeds(services.session, {
    async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {},
  });
  const agents = new AgentViews(services, feeds);
  Object.assign(services, { agents });
  attachCommandHandlers(services);
  cleanups.push(() => {
    agents.dispose();
    feeds.dispose();
    harness.overlay.dispose();
    harness.panels.dispose();
    manager.dispose();
    current.dispose();
  });
  return {
    ...harness, ...lifecycle, agents, manager, workers, notice, cancel, sessionListeners,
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
  it("keeps picker filtering and selection across timer ticks and opens the choice in a tab", async () => {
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
    expect(f.overlay.getState().kind).toBe("none");
    expect(f.agents.getSnapshot().id).toBe(second.id);
    expect(f.agents.getSnapshot().tabs.find((tab) => tab.active)).toMatchObject({ id: second.id, label: "sub-2", closable: true });
  });

  it("ticks live picker rows, freezes stopped durations, and cleans up on replacement", async () => {
    const f = fixture();
    vi.setSystemTime(10_000);
    const run = f.manager.start(assignment);
    await vi.advanceTimersByTimeAsync(0);
    const listeners = f.sessionListeners.size;
    await f.dispatch("/subagents");
    const description = (): string | undefined => {
      const state = f.overlay.getState();
      return state.kind === "picker" ? state.request.options.find((option) => option.value === run.id)?.description : undefined;
    };
    expect(description()).toContain("elapsed 0.0s");
    await vi.advanceTimersByTimeAsync(2000);
    expect(description()).toContain("elapsed 2.0s");
    f.manager.stop(run.id);
    await flush();
    expect(description()).toContain("duration 2.0s");
    await vi.advanceTimersByTimeAsync(5000);
    expect(description()).toContain("duration 2.0s");
    await f.dispatch(`/subagents restart ${run.id}`);
    await flush();
    expect(description()).toContain("elapsed");
    f.replaceSession();
    expect(f.overlay.getState().kind).toBe("none");
    expect(f.sessionListeners.size).toBe(listeners);
  });

  it("lists /orchestrator with model fallback configuration", () => {
    const command = buildDefaultCommandRegistry().get("orchestrator");
    expect(command?.name).toBe("orchestrator");
    expect(command?.description).toBe("show delegation status, configure subagent models and strategy, or turn subagents on/off");
    expect(command?.usage).toBe("[on|off|status|models|limit [1-15]|strategy [auto|peer|tiered]]");
  });

  it("lets the user control concurrency independently of delegation or model settings", async () => {
    const f = fixture();
    await f.dispatch("/orchestrator off");
    await f.dispatch("/orchestrator limit 1");
    expect(f.manager.capacity).toBe(1);
    expect(f.manager.enabled).toBe(false);
    await f.dispatch("/orchestrator limit 16");
    expect(f.notice).toHaveBeenLastCalledWith("warn", expect.stringContaining("1 to 15"));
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

  it("messages, pauses, stops and resumes an agent by id", async () => {
    const f = fixture();
    const { id } = f.manager.start(assignment);
    await flush();
    await f.dispatch(`/subagents send ${id}`);
    expect(f.notice).toHaveBeenLastCalledWith("warn", expect.stringContaining("send id <message>"));
    await f.dispatch(`/subagents send ${id} Inspect only the public route`);
    expect(f.notice).toHaveBeenLastCalledWith("info", `Message sent · ${id}`);
    expect(f.workers.get(id)?.takeMessages?.()).toMatchObject([{ from: "user", text: "Inspect only the public route" }]);
    expect(f.workers.get(id)?.takeMessages?.()).toEqual([]);
    expect(f.manager.get(id)?.attempt).toBe(1);
    await f.dispatch(`/subagents pause ${id}`);
    expect(f.pauseSubagent).toHaveBeenCalledExactlyOnceWith(id);
    expect(f.workers.get(id)?.pause?.aborted).toBe(true);
    await f.dispatch(`/subagents stop ${id}`);
    await flush();
    expect(f.manager.get(id)).toMatchObject({ status: "stopped", error: "Stopped by user" });
    await f.dispatch(`/subagents send ${id} Report only the missing evidence`);
    await flush();
    expect(f.workers.get(id)?.followup).toEqual({ prompt: "Report only the missing evidence", from: "user" });
    expect(f.manager.get(id)?.attempt).toBe(2);
  });

  it("says a merging agent stops after integration and a finished one has nothing to stop", async () => {
    const f = fixture();
    const { id } = f.manager.start(assignment);
    await flush();
    f.stopSubagent.mockReturnValueOnce("integrating");
    await f.dispatch(`/subagents stop ${id}`);
    expect(f.notice).toHaveBeenLastCalledWith("warn", `Merging completed changes; stop after integration · ${id}`);
    await f.dispatch(`/subagents stop ${id}`);
    expect(f.notice).toHaveBeenLastCalledWith("info", `Stop requested · ${id}`);
    await flush();
    await f.dispatch(`/subagents stop ${id}`);
    expect(f.notice).toHaveBeenLastCalledWith("warn", `Not running; nothing to stop · ${id}`);
  });

  it("switches between live agents and the main agent without cancelling work", async () => {
    const f = fixture();
    const first = f.manager.start(assignment);
    const second = f.manager.start({ ...assignment, title: "Inspect source", prompt: "Review the source implementation" });
    await flush();
    const listeners = f.sessionListeners.size;
    await f.dispatch("/subagents");
    f.overlay.selectPicker(first.id);
    expect(f.agents.getSnapshot().id).toBe(first.id);
    await f.dispatch("/subagents");
    const state = f.overlay.getState();
    if (state.kind !== "picker") throw new Error("expected picker");
    expect(state.request.options.filter((option) => option.active).map((option) => option.value)).toEqual([first.id]);
    f.overlay.selectPicker(second.id);
    expect(f.agents.getSnapshot().id).toBe(second.id);
    await f.dispatch("/subagents main");
    expect(f.agents.getSnapshot().id).toBe("main");
    expect(f.overlay.getState().kind).toBe("none");
    expect(f.sessionListeners.size).toBe(listeners);
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.manager.get(first.id)?.status).toBe("running");
    expect(f.manager.get(second.id)?.status).toBe("running");
  });

  it("reopens a closed tab from the picker or by id", async () => {
    const f = fixture();
    await f.dispatch("/subagents");
    const state = f.overlay.getState();
    expect(state.kind === "picker" && state.request.options.map((option) => option.value)).toEqual(["main"]);
    f.overlay.close();
    const run = f.manager.start(assignment);
    await flush();
    f.agents.close(run.id);
    expect(f.agents.getSnapshot().tabs.map((tab) => tab.id)).toEqual(["main"]);
    await f.dispatch(`/subagents ${run.id}`);
    expect(f.agents.getSnapshot()).toMatchObject({ id: run.id });
    expect(f.agents.getSnapshot().tabs.map((tab) => tab.id)).toEqual(["main", run.id]);
    expect(f.overlay.getState().kind).toBe("none");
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
    expect(f.notice).toHaveBeenLastCalledWith("warn", expect.stringContaining("apply id|discard id|rebase id"));
    await f.dispatch(`/subagents rebase ${run.id}`);
    await flush();
    expect(f.integrateSubagent).toHaveBeenLastCalledWith(run.id, "rebase");
    await f.dispatch("/subagents rebase");
    expect(f.notice).toHaveBeenLastCalledWith("warn", expect.stringContaining("rebase id"));
  });

  it("reverts a shared run with discard, restores it with apply and shows the manager's messages (4.13, R4)", async () => {
    const f = fixture();
    const run = f.manager.start(assignment);
    const workspace = { isolation: "shared" as const, source: project.cwd, checkout: project.cwd, cwd: project.cwd };
    const files = [{ path: "src/a.ts", change: "modified" as const }, { path: "src/b.ts", change: "modified" as const }];
    const kept = "Kept 1 files changed by others after this child: src/b.ts.";
    const settled = { ...run, status: "completed" as const, mode: "implement" as const, workspace };
    f.integrateSubagent.mockResolvedValueOnce({ ...settled, integration: { status: "discarded", files, conflicts: ["src/b.ts"], detail: kept } });
    await f.dispatch(`/subagents discard ${run.id}`);
    await flush();
    expect(f.integrateSubagent).toHaveBeenLastCalledWith(run.id, "discard");
    expect(f.notice).toHaveBeenLastCalledWith("warn", `${run.title} · reverted · 1 kept · ${kept}`);
    const restored = "Restored 2 files reverted by discard.";
    f.integrateSubagent.mockResolvedValueOnce({ ...settled, integration: { status: "direct", files, detail: restored } });
    await f.dispatch(`/subagents apply ${run.id}`);
    await flush();
    expect(f.notice).toHaveBeenLastCalledWith("info", `${run.title} · shared · edited 2 files · ${restored}`);
    f.integrateSubagent.mockRejectedValueOnce(new Error("Shared runs are already in the tree. Use discard to revert them."));
    await f.dispatch(`/subagents apply ${run.id}`);
    await flush();
    expect(f.notice).toHaveBeenLastCalledWith("warn", "Shared runs are already in the tree. Use discard to revert them.");
  });

  it("shows a run live in another process as elsewhere and accepts no action for it (R4)", async () => {
    const f = fixture();
    const { id, title } = f.manager.start(assignment);
    await flush();
    f.manager.stop(id, undefined, "user");
    await flush();
    vi.spyOn(ElsewhereRuns.prototype, "pid").mockReturnValue(4242);
    vi.spyOn(ElsewhereRuns.prototype, "livePid").mockReturnValue(4242);
    cleanups.push(() => vi.restoreAllMocks());
    await f.dispatch("/subagents");
    const state = f.overlay.getState();
    const description = state.kind === "picker" ? state.request.options.find((option) => option.value === id)?.description : undefined;
    expect(description).toContain("elsewhere · pid 4242");
    f.press("escape");
    const refused = `Subagent "${title}" is running in another clai process (pid 4242); manage it there or wait until it settles.`;
    for (const command of [`send ${id} Report the evidence`, `pause ${id}`, `stop ${id}`, `restart ${id}`]) {
      await f.dispatch(`/subagents ${command}`);
      expect(f.notice).toHaveBeenLastCalledWith("warn", refused);
    }
    await flush();
    expect(f.manager.get(id)).toMatchObject({ status: "stopped", attempt: 1 });
  });
});
