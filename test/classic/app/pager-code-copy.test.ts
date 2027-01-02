import { createElement } from "react";
import { render } from "ink-testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { ClassicApp } from "../../../src/classic/app/ClassicApp.js";
import type { MouseEvent } from "../../../src/classic/input/key-event.js";
import { stripAnsi } from "../../../src/classic/render/measure.js";
import { ServicesProvider } from "../../../src/ui-core/react/providers.js";
import { copyTabs, PAGER_MARKDOWN, SHELL_BLOCK, TEXT_BLOCK } from "../../fixtures/pager-code-blocks.js";
import { createHarness, type Harness } from "./harness.js";

let h: Harness | undefined;
let ui: ReturnType<typeof render> | undefined;

afterEach(() => {
  ui?.unmount();
  ui?.cleanup();
  h?.dispose();
  h = undefined;
  ui = undefined;
});

function mouse(x: number, y: number, options: Partial<MouseEvent> = {}): MouseEvent {
  return { button: "left", x, y, release: false, drag: false, scroll: undefined, ctrl: false, alt: false, shift: false, ...options };
}

function openPager(columns: number, rows: number, markdown: "force" | "plain" = "force") {
  const harness = createHarness({ columns, rows });
  h = harness;
  const view = render(createElement(ServicesProvider, { services: harness.services, children: createElement(ClassicApp, { wiring: harness.wiring }) }));
  ui = view;
  const writes = vi.spyOn(harness.services.ports.clipboard, "writeText").mockResolvedValue(undefined);
  harness.services.overlay.openPager("Notes", PAGER_MARKDOWN, undefined, undefined, markdown);
  const lines = () => stripAnsi(view.lastFrame() ?? "").split("\n");
  const click = (x: number, y: number) => {
    harness.wiring.handleMouse(mouse(x, y));
    harness.wiring.handleMouse(mouse(x, y, { release: true }));
  };
  return { harness, writes, lines, click };
}

it.each([60, 100])("copies whole fenced blocks from formatted pager tabs while scrolled at %i columns", async (columns) => {
  const { harness, writes, lines, click } = openPager(columns, 12);
  await vi.waitFor(() => expect(copyTabs(lines())).toHaveLength(1));
  const [first] = copyTabs(lines());
  expect(lines().some((line) => /│ ╰─+╯/.test(line))).toBe(false);
  click(first!.column, first!.row);
  expect(writes).toHaveBeenCalledExactlyOnceWith(TEXT_BLOCK);
  expect(harness.wiring.panelSelection.dragging).toBe(false);
  await vi.waitFor(() => expect(harness.toastTexts()).toContain("Copied code block"));
  harness.wiring.handleData("\x1b[F");
  await vi.waitFor(() => expect(lines().join("\n")).toContain("Outro paragraph."));
  const last = copyTabs(lines()).at(-1)!;
  click(last.column, last.row);
  expect(writes).toHaveBeenLastCalledWith(SHELL_BLOCK);
});

it("ignores the label, raw pages and plain pagers", async () => {
  const { harness, writes, lines, click } = openPager(80, 30);
  await vi.waitFor(() => expect(copyTabs(lines())).toHaveLength(3));
  const [first] = copyTabs(lines());
  click(lines()[first!.row]!.indexOf("text"), first!.row);
  expect(writes).not.toHaveBeenCalled();
  harness.wiring.handleData("r");
  await vi.waitFor(() => expect(lines().join("\n")).toContain("```text"));
  expect(copyTabs(lines())).toEqual([]);
  click(first!.column, first!.row);
  expect(writes).not.toHaveBeenCalled();
  harness.wiring.handleData("f");
  await vi.waitFor(() => expect(copyTabs(lines())).toHaveLength(3));
  harness.services.overlay.close();
  harness.services.overlay.openPager("Plain", PAGER_MARKDOWN, undefined, undefined, "plain");
  await vi.waitFor(() => expect(lines().join("\n")).toContain("```bash"));
  expect(copyTabs(lines())).toEqual([]);
});
