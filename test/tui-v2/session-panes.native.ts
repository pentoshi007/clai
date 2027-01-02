import assert from "node:assert/strict";
import { RGBA, TextAttributes } from "@opentui/core";
import { act, createElement, createRef } from "react";
import { testRender } from "@opentui/react/test-utils";
import { parseFinding } from "../../src/store/finding-record.js";
import { saveFinding } from "../../src/store/findings.js";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { findingsPane } from "../../src/ui-core/controllers/findings-controller.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { themeFor } from "../../src/ui-core/rendering/theme.js";
import { App } from "../../src/tui-v2/app/App.js";
import { PlanView } from "../../src/tui-v2/components/plan/plan-view.js";
import type { PlanInteractionPort } from "../../src/tui-v2/components/plan/plan-interaction.js";

const services = createCompositionRoot({ noHistory: true, identity: "hacker", provider: "openai", model: "test-model" });
const theme = themeFor("dark", "hacker");
const entry = parseFinding("f1", {
  title: "Bookings", cvss: 5.6, impact: "Recorded impact", evidence: "report 1", impactLevel: "moderate", trivial: false,
});
const plan = findingsPane({ sessionId: services.session.sessionId, revision: 1, entries: [entry] }, [], "bug_bounty");
const interactionRef = createRef<PlanInteractionPort>();
const setup = await testRender(createElement(PlanView, { theme, plan, services, width: 36, focused: true, interactionRef, onHide() {} }), {
  width: 36, height: 22, useThread: false,
});

async function settle(action: () => unknown = () => undefined) {
  await act(async () => { await action(); });
  await act(async () => { await setup.flush(); });
  return setup.captureCharFrame();
}

async function verifyAppLifecycle() {
  const appServices = createCompositionRoot({ noHistory: true, identity: "hacker", provider: "openai", model: "test-model" });
  const app = await testRender(createElement(ServicesProvider, { services: appServices, children: createElement(App) }), {
    width: 140, height: 40, kittyKeyboard: true, useThread: false,
  });
  const waitApp = async (action: () => unknown = () => undefined) => {
    await act(async () => { await action(); });
    await act(async () => { await app.flush(); });
    return app.captureCharFrame();
  };
  const waitText = async (pattern: RegExp) => {
    for (let i = 0; i < 40; i += 1) {
      const frame = await waitApp(() => new Promise(resolve => setTimeout(resolve, 10)));
      if (pattern.test(frame)) return frame;
    }
    return app.captureCharFrame();
  };
  const clickId = (id: string) => {
    const node = app.renderer.root.findDescendantById(id);
    assert.ok(node, `expected ${id}`);
    return waitApp(() => app.mockMouse.click(node.x, node.y));
  };
  try {
    let frame = await waitApp();
    assert.equal(app.renderer.root.findDescendantById("plan-pane"), undefined);
    assert.equal(app.renderer.root.findDescendantById("status-tasks-toggle"), undefined);
    assert.doesNotMatch(frame, /Tasks|Findings/);
    await waitApp(() => app.mockInput.pressKey("h", { ctrl: true }));
    frame = await waitText(/No findings yet/);
    assert.equal(app.renderer.root.findDescendantById("plan-pane"), undefined);
    assert.match(frame, /No findings yet/);
    await waitApp(() => saveFinding(appServices.session.sessionId, "findings.add", {
      title: "Bookings", cvss: 5.6, impact: "Recorded impact", evidence: "report 1", impactLevel: "moderate", trivial: false,
    }, true));
    frame = await waitApp();
    assert.ok(app.renderer.root.findDescendantById("plan-hide"));
    assert.equal(app.renderer.root.findDescendantById("status-tasks-toggle"), undefined);
    assert.match(frame, /1 recorded/);
    assert.match(frame, /READY/);
    assert.match(frame, /assessment/);
    assert.match(frame, /─ Findings ─/);
    assert.doesNotMatch(frame, / Tasks /);
    await clickId("plan-hide");
    assert.equal(app.renderer.root.findDescendantById("plan-pane"), undefined);
    assert.ok(app.renderer.root.findDescendantById("status-tasks-toggle"));
    assert.match(app.captureCharFrame(), /ctrl\+H:findings/);
    await waitApp(() => saveFinding(appServices.session.sessionId, "findings.add", {
      title: "Admin bypass", cvss: 8.1, impact: "Privilege escalation", evidence: "report 2", impactLevel: "major", trivial: false,
    }, true));
    assert.equal(app.renderer.root.findDescendantById("plan-pane"), undefined);
    frame = await clickId("status-tasks-toggle");
    assert.match(frame, /2 recorded/);
    assert.equal(app.renderer.root.findDescendantById("status-tasks-toggle"), undefined);
    assert.match(frame, /Ready for submission \(2\)/);
    await waitApp(() => saveFinding(appServices.session.sessionId, "findings.add", {
      title: "Pending review", category: "needs_work", evidence: "Waiting for reviewer",
    }, true));
    frame = await waitApp(() => saveFinding(appServices.session.sessionId, "findings.add", {
      title: "No change", category: "no_impact", evidence: "No effect observed",
    }, true));
    assert.match(frame, /Needs more work \(1\)/);
    assert.match(frame, /No verified impact \(1\)/);
    frame = await clickId("plan-task-category-ready-disclosure");
    assert.doesNotMatch(frame, /Bookings|Admin bypass/);
    assert.match(frame, /Pending review/);
    frame = await clickId("plan-task-category-needs_work-disclosure");
    assert.doesNotMatch(frame, /Pending review/);
    assert.match(frame, /No change/);
    frame = await clickId("plan-task-category-ready-disclosure");
    assert.match(frame, /Bookings/);
    assert.doesNotMatch(frame, /Pending review/);
    await waitApp(() => app.mockInput.pressKey("h", { ctrl: true }));
    assert.equal(app.renderer.root.findDescendantById("plan-pane"), undefined);
    assert.ok(app.renderer.root.findDescendantById("status-tasks-toggle"));
    await waitApp(() => app.resize(64, 40));
    frame = await waitApp(() => app.mockInput.pressKey("h", { ctrl: true }));
    assert.ok(app.renderer.root.findDescendantById("plan-hide"));
    assert.match(frame, /4 recorded/);
  } finally {
    await act(async () => { app.renderer.destroy(); });
    appServices.dispose();
  }
}

try {
  const frame = await settle();
  assert.match(frame, /Bug bounty findings/);
  assert.match(frame, /READY/);
  assert.match(frame, /bug bounty/);
  assert.match(frame, /1 recorded/);
  assert.match(frame, /F01 Bookings \[MEDIUM 5\.6\]/);
  assert.doesNotMatch(frame, /Recorded impact|tasks|implement/i);
  const titled = await settle(() => services.session.loadHistory([], {
    sessionId: services.session.sessionId, identity: "hacker", title: "Acme API audit",
  }));
  assert.match(titled, /Acme API audit/);
  assert.doesNotMatch(titled, /Bug bounty findings/);
  const button = setup.renderer.root.findDescendantById("plan-task-f1-disclosure");
  assert.ok(button);
  const click = () => setup.mockMouse.click(button.x, button.y);
  assert.match(await settle(click), /Recorded\s+impact/);
  const spans = setup.captureSpans().lines.flatMap(line => line.spans);
  const entryTitle = spans.find(span => span.text.includes("Bookings"));
  const detail = spans.find(span => span.text.includes("Recorded"));
  assert.ok(entryTitle);
  assert.ok(detail);
  const hackerTheme = themeFor("dark", "hacker");
  assert.deepEqual(entryTitle.fg.toInts(), RGBA.fromHex(hackerTheme.success).toInts());
  const entryRow = setup.renderer.root.findDescendantById("plan-task-f1");
  const rail = entryRow?.getChildren()[0]?.getChildren()[0] as { backgroundColor?: { toInts(): number[] } } | undefined;
  assert.deepEqual(rail?.backgroundColor?.toInts(), RGBA.fromHex(hackerTheme.success).toInts());
  assert.deepEqual(detail.fg.toInts(), RGBA.fromHex(hackerTheme.muted).toInts());
  assert.equal(detail.attributes, TextAttributes.DIM);
  assert.doesNotMatch(await settle(click), /Recorded\s+impact/);
  assert.match(await settle(() => interactionRef.current!.setSelectedExpanded(true)), /report 1/);
  assert.doesNotMatch(await settle(() => interactionRef.current!.setSelectedExpanded(false)), /report 1/);
  await verifyAppLifecycle();
  console.log("Native session panes passed");
} finally {
  await act(async () => { setup.renderer.destroy(); });
  services.dispose();
}
