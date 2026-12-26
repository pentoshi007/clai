import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { ClassicApp } from "../../../src/classic/app/ClassicApp.js";
import { ServicesProvider } from "../../../src/ui-core/react/providers.js";
import type { MouseEvent } from "../../../src/classic/input/key-event.js";
import { createHarness, type Harness } from "./harness.js";

let h: Harness | undefined;
let ui: ReturnType<typeof render> | undefined;
let copied: string[] = [];

afterEach(() => {
  ui?.unmount();
  ui?.cleanup();
  ui = undefined;
  h?.dispose();
  h = undefined;
  copied = [];
});

function mouse(x: number, y: number, options: Partial<MouseEvent> = {}): MouseEvent {
  return { button: "left", x, y, release: false, drag: false, scroll: undefined, ctrl: false, alt: false, shift: false, ...options };
}

function setup(columns = 100, rows = 32): Harness {
  h = createHarness({ columns, rows });
  vi.spyOn(h.services.ports.clipboard, "writeText").mockImplementation(async (text) => { copied.push(text); });
  ui = render(createElement(ServicesProvider, { services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }) }));
  return h;
}

async function shown(needle: string, timeout = 1000): Promise<{ x: number; y: number }> {
  let point = { x: -1, y: -1 };
  await vi.waitFor(() => {
    const lines = ui!.lastFrame()!.split("\n");
    const y = lines.findIndex((line) => line.includes(needle));
    expect(y).toBeGreaterThanOrEqual(0);
    point = { x: lines[y]!.indexOf(needle), y };
  }, { timeout });
  return point;
}

function drag(from: { x: number; y: number }, to: { x: number; y: number }): void {
  h!.wiring.handleMouse(mouse(from.x, from.y));
  h!.wiring.handleMouse(mouse(to.x, to.y, { drag: true }));
  h!.wiring.handleMouse(mouse(to.x, to.y, { release: true }));
}

const LINK = "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true";
const GMAIL = { title: "Gmail · GOOGLE_OAUTH_CLIENT_ID", prompt: `Google OAuth client ID (Desktop app)\n${LINK}\nSaved encrypted locally.` };

describe("classic panel text selection", () => {
  it.each([140, 80, 48])("copies the whole setup link at %i columns even when it wraps", async (columns) => {
    setup(columns, 34);
    void h!.services.overlay.openSecret(GMAIL);
    const start = await shown("https://");
    const saved = await shown("Saved encrypted");
    drag(start, { x: columns - 5, y: saved.y - 1 });
    await vi.waitFor(() => expect(copied).toEqual([LINK]));
    expect(h!.services.overlay.getState().kind).toBe("secret");
  });

  it("copies a typed value without the prompt mark or caret glyph", async () => {
    setup();
    void h!.services.overlay.openSecret({ ...GMAIL, reveal: true });
    await shown("Saved encrypted");
    h!.wiring.handleData("client-id-123");
    const start = await shown("client-id-123");
    drag({ x: start.x - 2, y: start.y }, { x: start.x + 30, y: start.y });
    await vi.waitFor(() => expect(copied).toEqual(["client-id-123"]));
  });

  it("selects backwards and highlights only while the panel shows the same text", async () => {
    setup();
    void h!.services.overlay.openSecret(GMAIL);
    const start = await shown("Saved encrypted");
    drag({ x: start.x + 4, y: start.y }, start);
    await vi.waitFor(() => expect(copied).toEqual(["Saved"]));
    expect(h!.wiring.panelSelection.getSnapshot()).toBeDefined();
    h!.wiring.handleData("\x1b");
    h!.services.overlay.cancelBlockingPrompt();
    await vi.waitFor(() => expect(h!.wiring.panelSelection.getSnapshot()).toBeUndefined());
  });

  it("does not copy on a plain click", async () => {
    setup();
    h!.services.overlay.openPager("Notes", "alpha beta", undefined, undefined, "plain");
    const point = await shown("alpha beta");
    drag(point, point);
    await Promise.resolve();
    expect(copied).toEqual([]);
    expect(h!.wiring.panelSelection.getSnapshot()).toBeUndefined();
  });

  it("copies pager text across rows and keeps the selection while scrolling", async () => {
    setup(100, 24);
    const body = Array.from({ length: 80 }, (_, index) => `row number ${index}`).join("\n");
    h!.services.overlay.openPager("Notes", body, undefined, undefined, "plain");
    const start = await shown("row number 1");
    const end = await shown("row number 3");
    drag(start, { x: end.x + "row number 3".length - 1, y: end.y });
    await vi.waitFor(() => expect(copied).toEqual(["row number 1\nrow number 2\nrow number 3"]));
    const selected = h!.wiring.panelSelection.getSnapshot();
    h!.wiring.handleMouse(mouse(start.x, start.y, { button: "none", scroll: "down" }));
    await vi.waitFor(() => expect(ui!.lastFrame()).not.toContain("row number 0"));
    expect(h!.wiring.panelSelection.getSnapshot()).toEqual(selected);
  });

  it("keeps extending past the bottom edge of a pager", async () => {
    setup(100, 24);
    const body = Array.from({ length: 80 }, (_, index) => `row number ${index}`).join("\n");
    h!.services.overlay.openPager("Notes", body, undefined, undefined, "plain");
    const start = await shown("row number 1");
    h!.wiring.handleMouse(mouse(start.x, start.y));
    h!.wiring.handleMouse(mouse(start.x, 23, { drag: true }));
    await shown("row number 40", 4000);
    h!.wiring.handleMouse(mouse(start.x, 23, { release: true }));
    await vi.waitFor(() => expect(copied).toHaveLength(1));
    expect(copied[0]!.startsWith("row number 1\nrow number 2\n")).toBe(true);
    expect(copied[0]).toContain("row number 39");
  });

  it("selects inside pickers without choosing an option", async () => {
    setup();
    h!.services.overlay.openPicker({ title: "Servers", options: [{ value: "gmail", label: "gmail connector" }, { value: "github", label: "github connector" }] } as never, () => { throw new Error("must not select"); });
    const start = await shown("github connector");
    drag(start, { x: start.x + 5, y: start.y });
    await vi.waitFor(() => expect(copied).toEqual(["github"]));
    expect(h!.services.overlay.getState().kind).toBe("picker");
  });
});

describe("classic composer text selection", () => {
  it("copies the dragged text and replaces it on typing", async () => {
    setup();
    h!.wiring.composer.setText("hello world again");
    const start = await shown("hello world");
    drag({ x: start.x + 6, y: start.y }, { x: start.x + 10, y: start.y });
    await vi.waitFor(() => expect(copied).toEqual(["world"]));
    h!.wiring.handleData("X");
    expect(h!.wiring.composer.text).toBe("hello X again");
    expect(h!.wiring.composer.getSnapshot().selection).toBeUndefined();
  });

  it.each([["backspace", "\x7f"], ["delete", "\x1b[3~"], ["option+backspace", "\x1b\x7f"]])("removes only the selection with %s", async (_name, bytes) => {
    setup();
    h!.wiring.composer.setText("hello world again");
    const start = await shown("hello world");
    drag({ x: start.x + 10, y: start.y }, { x: start.x + 6, y: start.y });
    h!.wiring.handleData(bytes);
    expect(h!.wiring.composer.text).toBe("hello  again");
  });

  it("selects across lines and drops the selection when the caret moves", async () => {
    setup();
    h!.wiring.composer.setText("first line\nsecond line");
    const first = await shown("first line");
    const second = await shown("second line");
    drag({ x: first.x + 6, y: first.y }, { x: second.x + 5, y: second.y });
    await vi.waitFor(() => expect(copied).toEqual(["line\nsecond"]));
    h!.wiring.handleData("\x1b[D");
    expect(h!.wiring.composer.getSnapshot().selection).toBeUndefined();
    expect(h!.wiring.composer.text).toBe("first line\nsecond line");
  });

  it("does not select transcript text behind the composer drag", async () => {
    setup();
    h!.wiring.composer.setText("hello world");
    const start = await shown("hello world");
    drag(start, { x: start.x + 4, y: 2 });
    expect(h!.services.selection.hasSelection()).toBe(false);
  });
});
