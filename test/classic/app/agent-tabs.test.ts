import { createElement } from "react";
import { render } from "ink-testing-library";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSubagentProject } from "../../helpers/subagent-project.js";
import { createTurnOutcome } from "../../../src/agent/turn-outcome.js";
import type { SubagentWorkerInput } from "../../../src/agent/subagents/types.js";
import { runSubagent } from "../../../src/agent/subagents/worker.js";
import { ClassicApp } from "../../../src/classic/app/ClassicApp.js";
import { stripAnsi } from "../../../src/classic/render/measure.js";
import { MAIN_AGENT_ID } from "../../../src/ui-core/agents/agent-id.js";
import { AGENT_RAIL_WIDTH } from "../../../src/ui-core/agents/agent-rail.js";
import { cycleIdentity } from "../../../src/ui-core/commands/identity-commands.js";
import { ServicesProvider } from "../../../src/ui-core/react/providers.js";
import { closeRow, labelRow } from "../../ui-core/agents/rail-rows.js";
import { createHarness, type Harness } from "./harness.js";

vi.mock("../../../src/agent/subagents/worker.js", () => ({ runSubagent: vi.fn() }));

const project = createSubagentProject();
afterAll(project.dispose);

const COLUMNS = 100;
const RAIL_COLUMN = COLUMNS - 2;
const inputs = new Map<string, SubagentWorkerInput>();
let h: Harness;
let ui: ReturnType<typeof render>;

beforeEach(() => {
  inputs.clear();
  vi.mocked(runSubagent).mockImplementation((input) => new Promise((resolve) => {
    inputs.set(input.run.id, input);
    input.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
  }));
  h = createHarness({
    columns: COLUMNS, rows: 40, commands: true,
    agent: { runTurn: async () => createTurnOutcome({ status: "succeeded", answer: "Noted", steps: 0, remainingCriteria: [] }) },
  });
  h.services.session.setOrchestrationEnabled(true);
  ui = render(createElement(ServicesProvider, { services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }) }));
});

afterEach(() => {
  ui.unmount();
  ui.cleanup();
  h.dispose();
  vi.clearAllMocks();
});

const lines = (): readonly string[] => stripAnsi(ui.lastFrame() ?? "").split("\n");
const rail = (): readonly string[] => lines().map((line) => line.padEnd(COLUMNS).slice(COLUMNS - AGENT_RAIL_WIDTH));
const closeControls = (): number => rail().filter((row) => row.includes("✖")).length;
const shows = (text: string): Promise<void> => vi.waitFor(() => expect(lines().join("\n")).toContain(text));
const hides = (text: string): Promise<void> => vi.waitFor(() => expect(lines().join("\n")).not.toContain(text));

function press(column: number, row: number): void {
  const event = { x: column, y: row, button: "left", release: false, drag: false, scroll: undefined, ctrl: false, alt: false, shift: false } as const;
  h.wiring.handleMouse(event);
  h.wiring.handleMouse({ ...event, release: true });
}

function pressTab(label: string): void {
  const row = labelRow(rail(), label);
  expect(row, rail().join("\n")).toBeGreaterThanOrEqual(0);
  press(RAIL_COLUMN, row);
}

async function start(title: string): Promise<string> {
  const { id } = h.services.session.subagents.start({ title, prompt: `Inspect the ${title}`, cwd: project.cwd, provider: "openai", model: "test" });
  await vi.waitFor(() => expect(inputs.has(id)).toBe(true));
  return id;
}

it("switches, expands, messages and closes agent tabs with the pointer", async () => {
  expect(closeControls()).toBe(0);
  const first = await start("routes");
  const second = await start("styles");
  await vi.waitFor(() => expect(closeControls()).toBe(2));

  pressTab("sub-1");
  await shows("Inspect the routes");
  await shows("▸ routes");
  inputs.get(first)!.observe?.({ type: "assistant-message", text: "Routes live in src/app" });
  await shows("Routes live in src/app");

  const info = lines().findIndex((line) => line.includes("▸ routes"));
  press(4, info);
  await shows("▾ routes");
  expect(lines().join("\n")).toContain(first);
  press(4, lines().findIndex((line) => line.includes("▾ routes")));
  await shows("▸ routes");

  h.wiring.composer.setText("Skip the vendored files");
  h.wiring.handleData("\r");
  expect(h.services.session.subagents.get(first)?.inbox).toMatchObject([{ from: "user", text: "Skip the vendored files" }]);
  h.wiring.composer.setText("draft for routes");

  pressTab("sub-2");
  await shows("Inspect the styles");
  await hides("Routes live in src/app");
  expect(h.wiring.composer.text).toBe("");

  press(RAIL_COLUMN, closeRow(rail(), "sub-2"));
  await shows("Routes live in src/app");
  expect(h.wiring.composer.text).toBe("draft for routes");
  expect(closeControls()).toBe(1);
  expect(h.services.session.subagents.get(second)?.status).toBe("running");

  pressTab("main");
  await hides("Routes live in src/app");
  expect(h.services.agents.viewingSubagent).toBe(false);
});

it("docks the rail on the right edge and restores the original layout once only main is left", async () => {
  const aboveStatus = (): readonly string[] => lines().slice(0, -1);
  const original = aboveStatus();
  expect(closeControls()).toBe(0);
  const id = await start("routes");
  await vi.waitFor(() => expect(closeControls()).toBe(1));
  const edge = lines().map((line) => line.padEnd(COLUMNS).at(COLUMNS - 1) ?? "");
  expect(edge).toContain("─");
  expect(edge.filter((glyph) => /[│┤┘]/.test(glyph))).toEqual([]);

  press(RAIL_COLUMN, closeRow(rail(), "sub-1"));
  await vi.waitFor(() => expect(aboveStatus()).toEqual(original));
  expect(h.services.session.subagents.get(id)?.status).toBe("running");
});

it("keeps the main agent's mode and identity while a subagent is in view", async () => {
  const shiftTab = { name: "tab", text: "", ctrl: false, alt: false, shift: true, meta: false };
  const cycleMode = (): void => { h.wiring.actions.handle("app.cycle-mode", "shift+tab", shiftTab); };
  const id = await start("routes");
  const { mode, identity } = h.services.session.getState();

  h.services.agents.activate(id);
  await shows("Inspect the routes");
  cycleMode();
  cycleIdentity(h.services);
  expect(h.services.session.getState()).toMatchObject({ mode, identity });
  expect(h.services.session.subagents.get(id)?.status).toBe("running");

  h.services.agents.activate(MAIN_AGENT_ID);
  await hides("Inspect the routes");
  cycleMode();
  expect(h.services.session.getState().mode).not.toBe(mode);
});

it.each(["developer", "hacker"] as const)("queues %s questions on main and preserves each caller's answers", async identity => {
  const { session, agents, ports, overlay } = h.services;
  session.setIdentity(identity);
  const first = await start("Review docs");
  const second = await start("Check spelling");
  agents.activate(second);
  const request = { questions: [{ question: "Choose a format?", options: [{ label: "Text" }, { label: "HTML" }], multiSelect: false }] };
  overlay.openPager("Reference", "Existing help");
  const one = inputs.get(first)!.askUser!({ ...request, requester: "main" });
  const two = inputs.get(second)!.askUser!(request);
  const main = ports.askUser!(request);
  expect(overlay.getState().kind).toBe("pager");
  overlay.close();
  await shows("sub-1 · Question · Review docs");
  expect(agents.viewingSubagent).toBe(false);
  expect(agents.activate(second)).toBe(false);
  const state = overlay.getState();
  if (state.kind !== "question") throw new Error("Expected a question");
  h.wiring.panels.handleKey("2", "2");
  expect(await one).toEqual([{ selected: ["HTML"] }]);
  await shows("sub-2 · Question · Check spelling");
  overlay.answerQuestions([{ selected: ["HTML"] }], state.request);
  expect(overlay.getState().kind).toBe("question");
  session.subagents.stop(second);
  expect(await two).toBeUndefined();
  await shows("main · Question");
  h.wiring.panels.handleKey("1", "1");
  expect(await main).toEqual([{ selected: ["Text"] }]);
  expect(overlay.isOpen()).toBe(false);
});

it("attributes permission review, queues the masked dialog and clears a cancelled draft", async () => {
  const { agents, ports, overlay } = h.services;
  const id = await start("Read docs");
  agents.activate(id);
  const child = inputs.get(id)!;
  expect(child.requestSecret).toBeUndefined();
  const consent = child.authorize!({ name: "creds.get", args: { id: "fixture-id" } }, { level: "confirm", reason: "Discloses an entry" });
  await shows("sub-1 · creds.get · Read docs");
  expect(agents.viewingSubagent).toBe(false);
  const controller = new AbortController();
  const request = { title: "Administrator access", prompt: "Password for sudo", requester: { number: 2, title: "Build" } };
  const pending = ports.requestSecret!({ ...request, signal: controller.signal });
  expect(overlay.getState().kind).toBe("confirm");
  overlay.answerConfirm(false);
  expect(await consent).toBe(false);
  await shows("sub-2 · Administrator access · Build");
  h.wiring.panels.handlePaste("dummy-password");
  const buffer = h.wiring.panels.getSnapshot().secret.buffer;
  expect(buffer.reveal()).toBe("dummy-password");
  expect(lines().join("\n")).not.toContain("dummy-password");
  expect(overlay.openOperationReview()).toBe(true);
  controller.abort();
  expect(await pending).toBeUndefined();
  expect(buffer.reveal()).toBe("");
  expect(overlay.isOpen()).toBe(false);
  const next = ports.requestSecret!({ ...request, requester: "main" });
  await shows("main · Administrator access");
  h.wiring.panels.handlePaste("fixture2");
  h.wiring.panels.handleKey("enter");
  expect(await next).toBe("fixture2");
});

it.each(["developer", "hacker"] as const)("keeps %s worker approval and cancellation separate from the next caller", async identity => {
  const { session, commands, ports, overlay } = h.services;
  session.setIdentity(identity);
  await commands.dispatch({ name: "orchestration", args: "off" });
  expect(session.subagents.enabled).toBe(false);
  await commands.dispatch({ name: "effort", args: "ultra" });
  expect(session.subagents.enabled).toBe(true);
  const controller = new AbortController();
  const requester = { number: 2, title: "Review docs" };
  const grant = ports.confirm!.confirmPentest(undefined, { requester, signal: controller.signal });
  const next = ports.confirm!.confirmTool({ name: "fs.delete", args: { path: "old.txt" } }, { requester: "main", reason: "Check the old draft" });
  await shows("sub-2 · Session authorization · Review docs");
  controller.abort();
  await expect(grant).resolves.toBe(false);
  await shows("main · fs.delete");
  expect(lines().join("\n").match(/Check the old draft/g)).toHaveLength(1);
  h.wiring.panels.handleKey("n");
  await expect(next).resolves.toBe(false);
  expect(overlay.isOpen()).toBe(false);
});
