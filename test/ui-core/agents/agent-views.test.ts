import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubagentWorkerInput } from "../../../src/agent/subagents/types.js";
import { useSubagentProject } from "../../helpers/subagent-project-hooks.js";
import { createTurnOutcome } from "../../../src/agent/turn-outcome.js";
import { runSubagent } from "../../../src/agent/subagents/worker.js";
import { MAIN_AGENT_ID } from "../../../src/ui-core/agents/agent-id.js";
import { footerMetrics } from "../../../src/ui-core/rendering/footer-metrics.js";
import { createSessionStateStore } from "../../../src/ui-core/react/use-session-state.js";
import type { AppServices } from "../../../src/ui-core/bootstrap/composition-root.js";
import { submitComposerPrompt } from "../../../src/ui-core/composer/submit-composer-prompt.js";
import type { TranscriptState } from "../../../src/ui-core/state/transcript-types.js";
import { createHarness, type Harness } from "../../classic/app/harness.js";

vi.mock("../../../src/agent/subagents/worker.js", () => ({ runSubagent: vi.fn() }));

const REPORT = "Status: complete\n\n## Findings\nFound it.\n\n## Evidence\n- src/a.ts:1\n\n## Next steps\nNone.\n\n## Coverage gaps\nNone.";
const projectCwd = useSubagentProject();

interface Work {
  readonly input: SubagentWorkerInput;
  readonly finish: (report: string) => void;
  readonly fail: (message: string) => void;
}

let harness: Harness;
let services: AppServices;
let work: Work[];

beforeEach(() => {
  work = [];
  vi.mocked(runSubagent).mockImplementation((input) => new Promise((resolve, reject) => {
    work.push({ input, finish: resolve, fail: (message) => reject(new Error(message)) });
    input.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
  }));
  harness = createHarness({ commands: true, agent: { runTurn: async () => createTurnOutcome({ status: "succeeded", answer: "Noted", steps: 0, remainingCriteria: [] }) } });
  services = harness.services;
  services.session.setOrchestrationEnabled(true);
});

afterEach(() => {
  harness.dispose();
  vi.clearAllMocks();
});

async function start(title: string): Promise<{ id: string; work: Work }> {
  const { id } = services.session.subagents.start({ title, prompt: `Inspect ${title}`, cwd: projectCwd, provider: "openai", model: "test" });
  await vi.waitFor(() => expect(work.some(({ input }) => input.run.id === id)).toBe(true));
  return { id, work: work.find(({ input }) => input.run.id === id)! };
}

const dispatch = (name: string, args = "") => services.commands.dispatch({ name, args, context: "composer" });

const tabs = () => services.agents.getSnapshot().tabs.map(({ label, tone, active }) => `${label}:${tone}${active ? ":active" : ""}`);

const texts = (state: TranscriptState): readonly string[] =>
  state.order.flatMap((id) => {
    const item = state.byId.get(id);
    return item && "text" in item && typeof item.text === "string" ? [item.text] : [];
  });

describe("agent views", () => {
  it("opens a tab for each started agent and colours it by outcome", async () => {
    expect(tabs()).toEqual(["main:idle:active"]);
    const done = await start("routes");
    const failed = await start("styles");
    const stopped = await start("tests");
    expect(tabs()).toEqual(["main:idle:active", "sub-1:active", "sub-2:active", "sub-3:active"]);
    done.work.finish(REPORT);
    failed.work.fail("Provider rejected the request");
    services.session.stopSubagent(stopped.id);
    await vi.waitFor(() => expect(tabs().slice(1)).toEqual(["sub-1:done", "sub-2:failed", "sub-3:done"]));
  });

  it("gives every agent its own transcript, session and prompt block", async () => {
    const first = await start("routes");
    const second = await start("styles");
    expect(services.agents.activate(first.id)).toBe(true);
    const view = services.agents.active;
    expect(view).not.toBe(services);
    first.work.input.observe?.({ type: "assistant-message", text: "Routes live in src/app" });
    expect(texts(view.transcript.getState())).toEqual(expect.arrayContaining(["Inspect routes", "Routes live in src/app"]));
    expect(texts(services.transcript.getState())).not.toContain("Routes live in src/app");
    expect(view.session.sessionId).not.toBe(services.session.sessionId);
    expect(view.session.getState()).toMatchObject({ running: true, title: "routes", provider: "openai", model: "test", queued: [] });
    services.agents.activate(second.id);
    expect(texts(services.agents.active.transcript.getState())).toEqual(["Inspect styles"]);
    services.agents.activate(MAIN_AGENT_ID);
    expect(services.agents.active).toBe(services);
  });

  it("sends composer prompts to the viewed agent as the user and shows them as waiting until read", async () => {
    const { id, work: active } = await start("routes");
    services.agents.activate(id);
    const view = services.agents.active;
    await submitComposerPrompt(view, "Skip the vendored files");
    expect(view.session.getState().queued).toEqual(["Skip the vendored files"]);
    expect(services.session.getState().queued).toEqual([]);
    expect(view.session.takeQueued(0)).toBe("Skip the vendored files");
    expect(active.input.takeMessages?.()).toEqual([]);
    await submitComposerPrompt(view, "Check the tests");
    expect(active.input.takeMessages?.()).toMatchObject([{ from: "user", text: "Check the tests" }]);
    expect(view.session.getState().queued).toEqual([]);
    active.finish(REPORT);
    await vi.waitFor(() => expect(view.session.getState().running).toBe(false));
    await submitComposerPrompt(view, "Now check the styles");
    await vi.waitFor(() => expect(work).toHaveLength(2));
    expect(work[1]!.input).toMatchObject({ run: { id, attempt: 2 }, followup: { prompt: "Now check the styles", from: "user" } });
    expect(texts(view.transcript.getState())).toContain("Now check the styles");
  });

  it("streams each worker's own rate and resets it across routes and attempts", async () => {
    const first = await start("routes");
    const second = await start("styles");
    services.agents.activate(first.id);
    const session = services.agents.active.session;
    const store = createSessionStateStore(session);
    const unsubscribe = store.subscribe(() => undefined);
    const rate = () => {
      const state = services.agents.active.session.getState();
      return footerMetrics(state.contextUsage!, state.generation, 80).rate;
    };
    const metrics = { outputTokens: 16, durationMs: 500, estimated: true as const };
    first.work.input.observe?.({ type: "generation-progress", metrics });
    second.work.input.observe?.({ type: "generation-progress", metrics: { outputTokens: 27, durationMs: 1000 } });
    await vi.waitFor(() => expect(store.getSnapshot().generation).toEqual(metrics));
    unsubscribe();
    expect(rate()).toBe("~32.0 tps");
    expect(services.session.getState().generation).toBeUndefined();
    services.agents.activate(second.id);
    expect(rate()).toBe("27.0 tps");
    services.session.subagents.chooseRoute(second.id, { provider: "openai", model: "test-2" });
    second.work.input.observe?.({ type: "generation-progress", metrics });
    expect(rate()).toBe("-- tps");
    services.agents.activate(first.id);
    first.work.input.observe?.({ type: "generation-completed", metrics: { outputTokens: 70, durationMs: 2000 } });
    first.work.finish(REPORT);
    await vi.waitFor(() => expect(session.getState().running).toBe(false));
    expect(rate()).toBe("35.0 tps");
    await session.submit("Review the route labels");
    await vi.waitFor(() => expect(work).toHaveLength(3));
    first.work.input.observe?.({ type: "generation-progress", metrics });
    expect(rate()).toBe("-- tps");
  });

  it("stops only the viewed agent", async () => {
    const first = await start("routes");
    const second = await start("styles");
    services.agents.activate(first.id);
    services.agents.active.cancel.abortForeground();
    await vi.waitFor(() => expect(services.session.subagents.get(first.id)).toMatchObject({ status: "stopped", error: "Stopped by user" }));
    expect(services.session.subagents.get(second.id)?.status).toBe("running");
  });

  it("applies the context limit to the viewed agent only", async () => {
    const first = await start("routes");
    const second = await start("styles");
    services.agents.activate(first.id);
    services.agents.active.session.setContextLimitTokens(50_000);
    expect(services.agents.active.session.getState().contextUsage?.contextLimit).toBe(50_000);
    expect(services.session.subagents.get(second.id)?.contextLimitTokens).toBeUndefined();
  });

  it("closes a tab without stopping its agent and restores the whole view on reopen", async () => {
    const first = await start("routes");
    const second = await start("styles");
    services.agents.activate(first.id);
    services.agents.close(first.id);
    expect(services.agents.getSnapshot().id).toBe(second.id);
    first.work.input.observe?.({ type: "assistant-message", text: "Found while closed" });
    expect(services.session.subagents.get(first.id)?.status).toBe("running");
    services.agents.activate(first.id);
    expect(tabs()).toEqual(["main:idle", "sub-2:active", "sub-1:active:active"]);
    expect(texts(services.agents.active.transcript.getState())).toContain("Found while closed");
    services.agents.close(MAIN_AGENT_ID);
    expect(tabs()[0]).toBe("main:idle");
  });

  it("cycles through open tabs and keeps one draft per agent", async () => {
    const first = await start("routes");
    expect(services.agents.cycle(1)).toBe(true);
    expect(services.agents.getSnapshot().id).toBe(first.id);
    services.agents.cycle(1);
    expect(services.agents.getSnapshot().id).toBe(MAIN_AGENT_ID);
    services.agents.cycle(-1);
    expect(services.agents.getSnapshot().id).toBe(first.id);
    expect(services.agents.swapDraft(MAIN_AGENT_ID, first.id, "for main")).toBe("");
    expect(services.agents.swapDraft(first.id, MAIN_AGENT_ID, "for the agent")).toBe("for main");
    expect(services.agents.swapDraft(MAIN_AGENT_ID, first.id, "")).toBe("for the agent");
  });

  it("applies model, effort and compaction commands to the viewed agent only", async () => {
    const { id, work: active } = await start("routes");
    const { provider, model, thinking } = services.session.getState();
    services.agents.activate(id);
    const view = services.agents.active;

    await dispatch("model", "gpt-4.1");
    await dispatch("effort", "low");
    expect(view.session.getState()).toMatchObject({ provider: "openai", model: "gpt-4.1", thinking: { enabled: true, effort: "low" } });
    expect(services.session.getState()).toMatchObject({ provider, model, thinking });
    expect(active.input.takeRoute?.()).toEqual({ provider: "openai", model: "gpt-4.1" });
    expect(active.input.takeRoute?.()).toBeUndefined();
    expect(active.input.chosenThinking?.()).toEqual({ enabled: true, effort: "low" });

    await dispatch("effort", "ultra");
    expect(view.session.getState().thinking).toEqual({ enabled: true, effort: "low" });

    expect(active.input.takeCompaction?.()).toBe(false);
    await dispatch("compact");
    expect(active.input.takeCompaction?.()).toBe(true);
    expect(active.input.takeCompaction?.()).toBe(false);

    active.finish(REPORT);
    await vi.waitFor(() => expect(view.session.getState().running).toBe(false));
    view.session.setModel("gpt-4.1-mini");
    await submitComposerPrompt(view, "Check the callers");
    await vi.waitFor(() => expect(work).toHaveLength(2));
    expect(work[1]!.input.run).toMatchObject({ chosenRoute: { provider: "openai", model: "gpt-4.1-mini" }, chosenThinking: { effort: "low" } });
  });

  it("leaves main-agent commands to the main agent's tab", async () => {
    const { id } = await start("routes");
    const { mode, sessionId } = services.session.getState();
    services.agents.activate(id);
    for (const name of ["ask", "plan", "clear"]) await dispatch(name);
    await dispatch("goal", "ship it");
    expect(services.session.getState()).toMatchObject({ mode, sessionId });
    expect(services.session.getState().goal).toBeUndefined();
    expect(services.session.subagents.get(id)?.status).toBe("running");
    services.agents.activate(MAIN_AGENT_ID);
    await dispatch("ask");
    expect(services.session.getState().mode).toBe("ask");
  });

  it("holds the rail still while tabs are clicked and recentres it when they are cycled", async () => {
    const first = await start("routes");
    const second = await start("styles");
    services.agents.perform({ kind: "scroll", start: 4 });
    expect(services.agents.getSnapshot()).toMatchObject({ id: MAIN_AGENT_ID, railStart: 4 });
    services.agents.perform({ kind: "activate", id: second.id, start: 4 });
    services.agents.perform({ kind: "close", id: second.id, start: 4 });
    expect(services.agents.getSnapshot()).toMatchObject({ id: first.id, railStart: 4 });
    services.agents.cycle(1);
    expect(services.agents.getSnapshot()).toMatchObject({ id: MAIN_AGENT_ID, railStart: undefined });
  });

  it("returns to the main agent when the session is replaced", async () => {
    const { id } = await start("routes");
    services.agents.activate(id);
    services.session.reset({ mintNewId: true });
    expect(services.agents.getSnapshot().id).toBe(MAIN_AGENT_ID);
    expect(tabs()).toEqual(["main:idle:active"]);
    expect(services.agents.activate(id)).toBe(false);
  });
});

it("limits the findings command and shortcuts to the main hacker view", async () => {
  services.session.setIdentity("hacker");
  const { id } = await start("Read documentation");
  services.agents.activate(id);
  expect(services.agents.active.session.identity).toBe("hacker");
  expect(await dispatch("findings")).toBe(false);
  expect(services.commands.resolve("plan")).toBeUndefined();
  expect(services.router.resolve("ctrl+h", "composer")).toBeUndefined();
  expect(services.router.resolve("ctrl+p", "composer")).toBeUndefined();
  services.agents.activate(MAIN_AGENT_ID);
  expect(services.commands.resolve("findings")).toBe("findings");
  expect(services.router.resolve("ctrl+h", "composer")).toBe("app.toggle-plan");
  expect(services.router.resolve("ctrl+p", "composer")).toBe("plan.toggle-detail");
});
