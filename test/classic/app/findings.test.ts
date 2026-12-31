import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClassicApp } from "../../../src/classic/app/ClassicApp.js";
import { stripAnsi } from "../../../src/classic/render/measure.js";
import { saveFinding } from "../../../src/store/findings.js";
import { formatShortcutsReference } from "../../../src/ui-core/actions/format-shortcuts.js";
import { ServicesProvider } from "../../../src/ui-core/react/providers.js";
import { createHarness, type Harness } from "./harness.js";

let dir: string;
let h: Harness;
let ui: ReturnType<typeof render>;
const frame = () => stripAnsi(ui.lastFrame() ?? "");
const shows = (text: string) => vi.waitFor(() => expect(frame()).toContain(text));
const hides = (text: string) => vi.waitFor(() => expect(frame()).not.toContain(text));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "clai-findings-ui-"));
  vi.stubEnv("CLAI_HISTORY_DIR", dir);
  h = createHarness({ columns: 100, rows: 40, commands: true });
  ui = render(createElement(ServicesProvider, { services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }) }));
});

afterEach(async () => {
  ui.unmount();
  ui.cleanup();
  h.dispose();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function click(text: string) {
  const lines = frame().split("\n");
  const y = lines.findIndex(line => line.includes(text));
  const x = lines[y]!.indexOf(text);
  const event = { x, y, button: "left", release: false, drag: false, scroll: undefined, ctrl: false, alt: false, shift: false } as const;
  h.wiring.handleMouse(event);
  h.wiring.handleMouse({ ...event, release: true });
}

it("changes completions, commands and active shortcuts on an identity switch", async () => {
  const { session, commands, router } = h.services;
  session.setMode("plan");
  expect(commands.resolve("findings")).toBeUndefined();
  expect(session.setIdentity("hacker")).toBe(true);
  for (const name of ["agent", "ask", "plan", "view-plan", "implement", "discard"]) {
    expect(commands.parse(`/${name}`)).toBeUndefined();
    expect(commands.help().some(row => row.command === `/${name}`)).toBe(false);
    expect(await commands.dispatch({ name })).toBe(false);
  }
  session.setMode("ask");
  session.setPlanApproved(true);
  expect(session.isPlanApproved()).toBe(false);
  expect(session.getState().mode).toBe("agent");
  expect(router.chordsFor("app.cycle-mode")).toEqual([]);
  expect(router.resolve("shift+tab", "composer")).toBeUndefined();
  expect(commands.suggestions("find").some(row => row.name === "findings")).toBe(true);
  expect(formatShortcutsReference(undefined, "hacker")).not.toMatch(/\b(plan|task|tasks)\b|cycle mode/i);
  expect(formatShortcutsReference(undefined, "hacker", true)).not.toMatch(/\bfindings\b/i);
  expect(session.setIdentity("developer")).toBe(true);
  expect(router.resolve("shift+tab", "composer")).toBe("app.cycle-mode");
  expect(commands.resolve("plan")).toBe("plan");
  expect(commands.resolve("findings")).toBeUndefined();
});

it("stays hidden until an entry appears, then shows, expands and hides findings per session", async () => {
  const { session, commands } = h.services;
  session.setIdentity("hacker");
  expect(frame()).not.toContain("ctrl+H:findings");
  expect(frame()).not.toContain("Findings");
  expect(await commands.dispatch({ name: "findings" })).toBe(true);
  await shows("No confirmed findings yet");
  expect(frame()).not.toContain("ctrl+H:findings");
  expect(h.wiring.planVisibleValue).toBe(false);
  const sessionId = session.sessionId;
  await saveFinding(sessionId, "findings.add", {
    title: "Bookings", cvss: 5.6, impact: "Recorded impact", evidence: "report 1", impactLevel: "moderate", trivial: false,
  });
  await shows("ctrl+H:findings");
  expect(h.wiring.planVisibleValue).toBe(false);
  h.wiring.actions.handle("app.toggle-plan", "ctrl+h", { text: "" });
  await shows("+ Bookings [MEDIUM 5.6]");
  click("+ Bookings");
  await shows("Recorded impact");
  click("- Bookings");
  await hides("Recorded impact");
  h.wiring.actions.handle("plan.toggle-detail", "enter", { text: "" });
  await shows("Recorded impact");
  h.wiring.actions.handle("app.toggle-plan", "ctrl+h", { text: "" });
  await hides("Bookings");
  h.wiring.actions.handle("plan.toggle-detail", "ctrl+p", { text: "" });
  await shows("report 1");
  h.services.overlay.close();
  session.loadHistory([], { sessionId: "another", identity: "hacker" });
  await hides("ctrl+H:findings");
  await commands.dispatch({ name: "findings" });
  await shows("No confirmed findings yet");
  await hides("Bookings");
  session.loadHistory([], { sessionId, identity: "hacker" });
  await shows("ctrl+H:findings");
  await commands.dispatch({ name: "findings" });
  await shows("Bookings [MEDIUM 5.6]");
});
