import type { RunTurnHandlers } from "../../../src/app/ports/agent-port.js";
import { CONTEXT_EDIT_ICON } from "../../../src/ui-core/rendering/context-limit.js";
import { createTurnOutcome } from "../../../src/agent/turn-outcome.js";
import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { ClassicApp } from "../../../src/classic/app/ClassicApp.js";
import { ServicesProvider } from "../../../src/ui-core/react/providers.js";
import { createHarness, type Harness } from "./harness.js";

let harness: Harness | undefined;
let ui: ReturnType<typeof render> | undefined;

afterEach(() => {
  ui?.unmount();
  ui?.cleanup();
  harness?.dispose();
  ui = undefined;
  harness = undefined;
});

/** The status row is last, directly under the composer whose first row carries the mode badge. */
function expectFooterLast(frame: readonly string[], rows: number): void {
  const plain = frame.map((row) => row.replace(/\x1b\[[0-9;]*m/g, ""));
  expect(plain[rows - 1]).toContain(`${CONTEXT_EDIT_ICON} `);
  expect(plain[rows - 2]).toMatch(/^━+$/);
  expect(plain.some((row) => /^━+ agent  \S/.test(row))).toBe(true);
  expect(plain.some((row) => /^❯ /.test(row))).toBe(true);
}

it.each([[40, 12], [80, 24], [120, 40], [160, 50]])("keeps classic footer on the last row at %i×%i", async (columns, rows) => {
  harness = createHarness({ columns, rows });
  ui = render(createElement(ServicesProvider, {
    services: harness.services, children: createElement(ClassicApp, { wiring: harness.wiring }),
  }));
  await vi.waitFor(() => {
    const frame = ui!.lastFrame()!.split("\n");
    expect(frame).toHaveLength(rows);
    expectFooterLast(frame, rows);
  });
  harness.wiring.composer.setText("draft line\n".repeat(8));
  await vi.waitFor(() => {
    const frame = ui!.lastFrame()!.split("\n");
    expect(frame).toHaveLength(rows);
    expectFooterLast(frame, rows);
  });
});

it.each([40, 80])("renders live, exact, idle, and next-turn TPS below the classic composer at %i columns", async (columns) => {
  let handlers: RunTurnHandlers | undefined;
  let finish: (() => void) | undefined;
  const h = createHarness({
    columns, rows: 24,
    agent: {
      async runTurn(_request, next) {
        handlers = next;
        await new Promise<void>((resolve) => { finish = resolve; });
        return createTurnOutcome({ status: "succeeded", answer: "done", steps: 1, remainingCriteria: [] });
      },
    },
  });
  harness = h;
  const rendered = render(createElement(ServicesProvider, {
    services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }),
  }));
  ui = rendered;
  const footer = () => rendered.lastFrame()!.split("\n")[23]!;
  let pending = h.services.session.submit("measure generation");
  try {
    await vi.waitFor(() => expect(handlers).toBeDefined());
    handlers!.onEvent({ type: "generation-progress", metrics: { phase: "reasoning", outputTokens: 1_000, durationMs: 4_000 } });
    await vi.waitFor(() => expect(footer()).toContain("250.0 tps"));
    expect(rendered.lastFrame()!.split("\n")[20]).not.toContain(" agent ");
    expect(footer()).not.toMatch(/think|thk/);
    handlers!.onEvent({ type: "generation-progress", metrics: { phase: "response", outputTokens: 100, durationMs: 2_000, estimated: true } });
    await vi.waitFor(() => expect(footer()).toContain("~50.0 tps"));
    expect(footer()).not.toMatch(/think|thk/);
    expect(h.services.session.getState().running).toBe(true);
    handlers!.onEvent({
      type: "generation-completed", metrics: { outputTokens: 1_123, durationMs: 6_000 },
      progress: { phase: "response", outputTokens: 123, durationMs: 2_000 },
    });
    finish?.();
    await pending;
    await vi.waitFor(() => expect(footer()).toContain("61.5 tps"));
    expect(footer()).not.toMatch(/~|tok\/s/);
    handlers = undefined;
    pending = h.services.session.submit("next generation");
    await vi.waitFor(() => expect(handlers).toBeDefined());
    expect(footer()).toContain("61.5 tps");
    handlers!.onEvent?.({ type: "generation-progress", metrics: { outputTokens: 80, durationMs: 2_000, estimated: true } });
    await vi.waitFor(() => expect(footer()).toContain("~40.0 tps"));
  } finally {
    finish?.();
    await pending;
  }
});

it.each([40, 80, 120].flatMap((columns) =>
  (["completed", "aborted", "error"] as const).map((status) => ({ columns, status })),
))("keeps aggregate TPS only below the composer after $status at $columns columns", async ({ columns, status }) => {
  let handlers: RunTurnHandlers | undefined;
  let finish: (() => void) | undefined;
  const outcome = createTurnOutcome({ status: "succeeded", answer: "done", steps: 2, remainingCriteria: [] });
  const h = createHarness({
    columns, rows: 30,
    agent: {
      async runTurn(_request, next) {
        handlers = next;
        await new Promise<void>((resolve) => { finish = resolve; });
        return outcome;
      },
    },
  });
  harness = h;
  ui = render(createElement(ServicesProvider, {
    services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }),
  }));
  const pending = h.services.session.submit("measure aggregate generation");
  try {
    await vi.waitFor(() => expect(handlers).toBeDefined());
    handlers!.onEvent({ type: "turn-start", prompt: "measure aggregate generation" });
    handlers!.onEvent({ type: "generation-completed", metrics: { outputTokens: 66, durationMs: 3_000 } });
    handlers!.onEvent({ type: "generation-completed", metrics: { outputTokens: 500, durationMs: 7_000 } });
    if (status === "completed") handlers!.onEvent({ type: "turn-end", finalAnswer: "done", steps: 2, outcome });
    if (status === "aborted") handlers!.onEvent({ type: "turn-aborted" });
    if (status === "error") handlers!.onEvent({ type: "turn-error", message: "fixture error" });
    finish?.();
    await pending;
    await vi.waitFor(() => {
      const lines = ui!.lastFrame()!.split("\n");
      expect(lines[29]).toContain("56.6 tps");
      const transcript = lines.slice(0, 29).join("\n");
      expect(transcript).toContain("Worked for");
      if (status !== "completed") expect(transcript).toContain(status);
      expect(transcript).not.toMatch(/tok\/s|\btps\b/);
    });
    expect(h.services.session.getState().generation).toEqual({ outputTokens: 566, durationMs: 10_000 });
  } finally {
    finish?.();
    await pending;
  }
});

it("keeps one blank row between overflowing transcript blocks and the composer", async () => {
  let handlers: RunTurnHandlers | undefined;
  let finish: (() => void) | undefined;
  const h = createHarness({
    columns: 80, rows: 20,
    agent: {
      async runTurn(_request, next) {
        handlers = next;
        await new Promise<void>((resolve) => { finish = resolve; });
        return createTurnOutcome({ status: "succeeded", answer: "done", steps: 1, remainingCriteria: [] });
      },
    },
  });
  harness = h;
  ui = render(createElement(ServicesProvider, {
    services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }),
  }));
  const pending = h.services.session.submit("overflow transcript");
  try {
    await vi.waitFor(() => expect(handlers).toBeDefined());
    handlers!.onEvent({ type: "turn-start", prompt: "overflow transcript" });
    for (let i = 1; i <= 8; i += 1) {
      handlers!.onEvent({ type: "tool-call", id: `c${i}`, name: "shell.exec", argsDisplay: `echo ${i}` });
      handlers!.onEvent({ type: "tool-start", id: `c${i}` });
      handlers!.onEvent({ type: "tool-output", id: `c${i}`, chunk: "line\n".repeat(4) });
      handlers!.onEvent({ type: "tool-result", id: `c${i}`, ok: true, summary: `done ${i}` });
    }
    let lastBottomLine = "";
    await vi.waitFor(() => {
      const lines = ui!.lastFrame()!.split("\n").map((row) => row.replace(/\x1b\[[0-9;]*m/g, ""));
      const composerTop = lines.findIndex((row) => /^━+/.test(row));
      expect(composerTop).toBeGreaterThan(2);
      expect(lines[composerTop - 1]?.trim()).toBe("");
      expect(lines[composerTop - 2]?.trim()).not.toBe("");
      lastBottomLine = lines[composerTop - 2]!;
      const lastToolStart = lines.findLastIndex((row, idx) => idx < composerTop && row.includes("Shell "));
      expect(lastToolStart).toBeGreaterThan(1);
      expect(lines[lastToolStart - 1]?.trim()).toBe("");
      expect(lines[lastToolStart - 2]?.trim()).not.toBe("");
    });
    h.wiring.scrollFeed(1);
    await vi.waitFor(() => {
      const lines = ui!.lastFrame()!.split("\n").map((row) => row.replace(/\x1b\[[0-9;]*m/g, ""));
      const composerTop = lines.findIndex((row) => /^━+/.test(row));
      expect(composerTop).toBeGreaterThan(2);
      expect(lines[composerTop - 1]).toContain(lastBottomLine.trim().slice(0, 20));
      expect(lines[composerTop - 1]).toContain("[↓ Jump to latest]");
    });
  } finally {
    finish?.();
    await pending;
  }
});
