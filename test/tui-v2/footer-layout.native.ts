import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { act, createElement } from "react";
import { RGBA } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { App } from "../../src/tui-v2/app/App.js";
import { installShrinkResizeGuard } from "../../src/tui-v2/bootstrap/shrink-resize-guard.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { composerActionPort } from "../../src/ui-core/composer/composer-action-port.js";
import { CONTEXT_EDIT_ICON } from "../../src/ui-core/rendering/context-limit.js";
import { colorHex, composerBorderToken, themeFor } from "../../src/ui-core/rendering/theme.js";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import type { RunTurnHandlers } from "../../src/app/ports/agent-port.js";
import "./offline-free-catalog.js";

let finish: (() => void) | undefined;
let activeHandlers: RunTurnHandlers | undefined;
const services = createCompositionRoot({
  noHistory: true, mode: "agent", provider: "free", model: "fixture-model",
  agent: {
    async runTurn(_request, handlers) {
      activeHandlers = handlers;
      await new Promise<void>((resolve) => { finish = resolve; });
      return createTurnOutcome({ status: "succeeded", answer: "", steps: 1, remainingCriteria: [] });
    },
  },
  persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  capabilities: detectCapabilities({ env: {}, stdoutIsTTY: true, stdinIsTTY: true, columns: 120, rows: 40 }),
});
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), {
  width: 120, height: 40, useThread: false,
});
async function settle(action: () => void): Promise<void> {
  await act(async () => { action(); await new Promise(resolve => setTimeout(resolve, 30)); });
  await act(async () => { await setup.flush(); });
}
function assertComposerModeColor(mode: "agent" | "plan" | "ask", identity: "developer" | "hacker" = "developer"): void {
  const theme = themeFor(services.capabilities.themeHint, identity);
  const expected = RGBA.fromHex(colorHex(theme[composerBorderToken(mode)]));
  const lines = setup.captureSpans().lines;
  const bottomIndex = lines.findLastIndex((line) => /^━+\s*$/.test(line.spans.map((span) => span.text).join("")));
  assert.ok(bottomIndex > 1, "missing composer bottom border");
  const topIndex = lines.findLastIndex((line, index) => index < bottomIndex && line.spans.map((span) => span.text).join("").startsWith("━"));
  assert.ok(topIndex >= 0, "missing composer top border");
  const topText = lines[topIndex]!.spans.map((span) => span.text).join("");
  assert.doesNotMatch(topText, / (agent|plan|ask) /i);
  const topRule = lines[topIndex]!.spans.find((span) => span.text.includes("━"));
  const bottomRule = lines[bottomIndex]!.spans.find((span) => span.text.includes("━"));
  const promptMark = lines[topIndex + 1]!.spans.find((span) => span.text.includes("❯"));
  assert.ok(topRule?.fg.equals(expected), `expected ${mode} top border ${colorHex(theme[composerBorderToken(mode)])}`);
  assert.ok(bottomRule?.fg.equals(expected), `expected ${mode} bottom border ${colorHex(theme[composerBorderToken(mode)])}`);
  assert.ok(promptMark?.fg.equals(expected), `expected ${mode} prompt mark ${colorHex(theme[composerBorderToken(mode)])}`);
}

function assertFooterLast(height: number): void {
  const rows = setup.captureCharFrame().split("\n");
  assert.match(rows[height - 1]!, new RegExp(`${CONTEXT_EDIT_ICON} \\d`), rows[height - 1]);
  assert.match(rows[height - 2]!, /^━+\s*$/, rows[height - 2]);
  assert.ok(rows.some((row) => /^━+ free/.test(row)), "the composer top border omits the mode badge before provider meta");
  assert.ok(rows.some((row) => /^❯ /.test(row)), "the composer row leads with the prompt mark");
}

try {
  const signals = new EventEmitter();
  const terminal = { columns: 120, rows: 40 };
  const dispose = installShrinkResizeGuard({ renderer: setup.renderer, terminal, signals });
  try {
    await settle(() => {
      terminal.rows = 39;
      signals.emit("SIGWINCH");
      terminal.rows = 40;
      signals.emit("SIGWINCH");
    });
    assertFooterLast(40);
    const freshFooter = setup.captureCharFrame().split("\n")[39]!;
    assert.match(freshFooter, /● Developer/);
    assert.match(freshFooter, /Hacker/);
  } finally {
    dispose();
  }
  for (const [width, height] of [[120, 40], [80, 24], [40, 12], [160, 50], [80, 16], [120, 40]] as const) {
    await settle(() => setup.resize(width, height));
    assertFooterLast(height);
    await settle(() => composerActionPort.insert("draft line\n".repeat(8)));
    assertFooterLast(height);
    await settle(() => composerActionPort.clear());
  }
  assertComposerModeColor("agent");
  await settle(() => setup.mockInput.pressKey("\x1b[Z"));
  assert.equal(services.session.getState().mode, "plan");
  assert.match(setup.captureCharFrame(), /PLAN MODE/);
  assert.doesNotMatch(setup.captureCharFrame(), /^━+ plan\b/m);
  assertComposerModeColor("plan");
  await settle(() => services.session.setMode("ask"));
  assert.match(setup.captureCharFrame(), /ASK MODE/);
  assert.doesNotMatch(setup.captureCharFrame(), /^━+ ask\b/m);
  assertComposerModeColor("ask");
  await settle(() => services.session.setMode("agent"));
  assert.match(setup.captureCharFrame(), /AGENT MODE/);
  assertComposerModeColor("agent");
  let pending: ReturnType<typeof services.session.submit> | undefined;
  await settle(() => { pending = services.session.submit("measure generation"); });
  assert.ok(finish);
  assert.doesNotMatch(setup.captureCharFrame(), /^━+ (?:agent|plan|ask)  /m);
  await settle(() => activeHandlers?.onEvent({ type: "model-submitted" }));
  assert.match(setup.captureCharFrame().split("\n")[39]!, /-- tps/);
  await settle(() => activeHandlers?.onEvent({ type: "generation-progress", metrics: { phase: "tool", outputTokens: 60, durationMs: 2_000, estimated: true } }));
  assert.match(setup.captureCharFrame().split("\n")[39]!, /~30\.0 tps/);
  await settle(() => activeHandlers?.onEvent({ type: "model-submitted" }));
  assert.match(setup.captureCharFrame().split("\n")[39]!, /~30\.0 tps/);
  await settle(() => activeHandlers?.onEvent({
    type: "generation-progress", metrics: { phase: "reasoning", outputTokens: 1_000, durationMs: 4_000, estimated: true },
  }));
  assert.match(setup.captureCharFrame().split("\n")[39]!, /~250\.0 tps/);
  assert.doesNotMatch(setup.captureCharFrame(), /think|thk/);
  await settle(() => setup.resize(24, 30));
  assert.match(setup.captureCharFrame().split("\n")[29]!, /~250\.0 tps/);
  await settle(() => activeHandlers?.onEvent({ type: "generation-progress", metrics: { phase: "response", outputTokens: 123, durationMs: 2_000, estimated: true } }));
  for (const busy of [true, false]) {
    if (!busy) await act(async () => {
      activeHandlers?.onEvent({
        type: "generation-completed", metrics: { outputTokens: 1_123, durationMs: 6_000 },
        progress: { phase: "response", outputTokens: 123, durationMs: 2_000 },
      });
      finish?.();
      await pending;
    });
    for (const width of [24, 40, 80, 120]) {
      await settle(() => setup.resize(width, 30));
      const footer = setup.captureCharFrame().split("\n")[29]!;
      assert.match(footer, busy ? /~61\.5 tps/ : /61\.5 tps/);
      assert.doesNotMatch(footer, /\bctx\b|⇧⇥|S-tab|tok\/s/);
      assert.equal(services.session.getState().running, busy);
    }
  }
  await settle(() => { pending = services.session.submit("next generation"); });
  assert.match(setup.captureCharFrame().split("\n")[29]!, /61\.5 tps/);
  await settle(() => activeHandlers?.onEvent?.({ type: "generation-progress", metrics: { outputTokens: 100, durationMs: 2_000, estimated: true } }));
  assert.match(setup.captureCharFrame().split("\n")[29]!, /~50\.0 tps/);
  await act(async () => { finish?.(); await pending; });
  assert.match(setup.captureCharFrame().split("\n")[29]!, /~50\.0 tps/);
  for (const status of ["completed", "aborted", "error"] as const) {
    await settle(() => { pending = services.session.submit("hi"); });
    await settle(() => {
      activeHandlers?.onEvent({ type: "turn-start", prompt: "hi" });
      activeHandlers?.onEvent({ type: "generation-completed", metrics: { outputTokens: 66, durationMs: 3_000 } });
      activeHandlers?.onEvent({ type: "generation-completed", metrics: { outputTokens: 500, durationMs: 7_000 } });
    });
    assert.match(setup.captureCharFrame().split("\n")[29]!, /71\.4 tps/);
    await act(async () => {
      const outcome = createTurnOutcome({ status: "succeeded", answer: "hi", steps: 2, remainingCriteria: [] });
      if (status === "completed") activeHandlers?.onEvent({ type: "turn-end", finalAnswer: "hi", steps: 2, outcome });
      if (status === "aborted") activeHandlers?.onEvent({ type: "turn-aborted" });
      if (status === "error") activeHandlers?.onEvent({ type: "turn-error", message: "fixture error" });
      finish?.();
      await pending;
    });
    for (const width of [40, 80, 120]) {
      await settle(() => setup.resize(width, 30));
      const frame = setup.captureCharFrame();
      assert.match(frame, /Worked for/);
      if (status !== "completed") assert.ok(frame.includes(status), frame);
      assert.doesNotMatch(frame, /tok\/s/);
      assert.match(frame.split("\n")[29]!, /56\.6 tps/);
      assert.doesNotMatch(frame.split("\n").slice(0, 29).join("\n"), /\btps\b/);
      assert.doesNotMatch(frame, /71\.4 tps/);
    }
  }
  await settle(() => services.session.loadHistory([{ role: "user", content: "hi" }], { identity: "hacker" }));
  assert.match(setup.captureCharFrame(), /HACKER/);
  assertComposerModeColor("agent", "hacker");
  await settle(() => services.session.setIdentity("developer"));
  assertComposerModeColor("agent", "developer");
  console.log("Native footer layout passed: resize, multiline drafts, live/exact/idle/new-turn throughput, aggregate TPS below composer only, compact labels, Shift+Tab keyboard behavior, and identity theming");
} finally {
  await act(async () => { services.dispose(); setup.renderer.destroy(); });
  await setup.renderer.idle();
}
