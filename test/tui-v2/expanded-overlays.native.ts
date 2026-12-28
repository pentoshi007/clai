import assert from "node:assert/strict";
import { act, createElement } from "react";
import { writeFile } from "node:fs/promises";
import { testRender } from "@opentui/react/test-utils";
import { RGBA, ScrollBoxRenderable, type Renderable } from "@opentui/core";
import { createCompositionRoot } from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { attachCommandHandlers } from "../../src/ui-core/commands/command-handlers.js";
import { ServicesProvider } from "../../src/ui-core/react/providers.js";
import { App } from "../../src/tui-v2/app/App.js";
import { overlaySize } from "../../src/ui-core/layout/overlay-size.js";
import { layoutPickerOptions } from "../../src/ui-core/rendering/picker-layout.js";
import { centerChromeRow, wrapPagerLine } from "../../src/ui-core/rendering/pager-chrome.js";
import { themeFor } from "../../src/ui-core/rendering/theme.js";
import { createPlan } from "../../src/store/plan.js";

const services = createCompositionRoot({
  noHistory: true,
  provider: "openai",
  model: "test-model",
  persistence: { async saveSession() {}, async loadPlan() { return undefined; }, async savePlan() {}, async deletePlan() {} },
  capabilities: detectCapabilities({ env: { COLORTERM: "truecolor" }, stdoutIsTTY: true, stdinIsTTY: true, columns: 120, rows: 40 }),
});
attachCommandHandlers(services);
const setup = await testRender(createElement(ServicesProvider, { services, children: createElement(App) }), { width: 120, height: 40, kittyKeyboard: true, useThread: false });
const settle = async (action: () => unknown = () => undefined, waitMs = 80): Promise<string> => {
  await act(async () => {
    await action();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  });
  await act(async () => { await setup.flush(); });
  return setup.captureCharFrame();
};
const evidence: string[] = [];
const theme = themeFor(services.capabilities.themeHint);
const settlesUntil = async (
  predicate: (frame: string) => boolean,
  tries = 12,
): Promise<string> => {
  let frame = setup.captureCharFrame();
  for (let i = 0; i < tries && !predicate(frame); i++) frame = await settle(() => undefined, 120);
  return frame;
};
const assertPickerTitle = (title: string, width: number): void => {
  const heading = setup.renderer.root.findDescendantById("picker-title");
  assert.ok(heading);
  assert.equal(heading.width, width);
  const row = setup.captureSpans().lines[heading.y]!;
  const text = row.spans.map((span) => span.text).join("");
  assert.equal(text.slice(heading.x, heading.x + width), centerChromeRow(title, width));
  const foregrounds = row.spans.flatMap((span) => Array.from({ length: span.width }, () => span.fg));
  const backgrounds = row.spans.flatMap((span) => Array.from({ length: span.width }, () => span.bg));
  assert.ok(foregrounds.slice(heading.x, heading.x + width).every((color) => color.equals(RGBA.fromHex(theme.white))));
  assert.ok(backgrounds.slice(heading.x, heading.x + width).every((color) => color.equals(RGBA.fromHex(theme.background.hex))));
};
const assertRowBackground = (label: string, expected: string): void => {
  const row = setup.captureSpans().lines.find((line) => line.spans.some((span) => span.text.includes(label)));
  assert.ok(row, `Missing row for ${label}`);
  const cells = row.spans.flatMap((span) => Array.from({ length: span.width }, () => span.bg));
  const inset = setup.renderer.root.findDescendantById("picker-options")?.x ?? 1;
  const background = RGBA.fromHex(expected);
  assert.ok(cells.slice(inset, -inset).every((color) => color.equals(background)), `Background for ${label}`);
};
const assertPickerFocusContrast = (label: string): void => {
  const span = setup.captureSpans().lines.flatMap((line) => line.spans)
    .find((candidate) => candidate.text.includes(label));
  assert.ok(span);
  assert.ok(span.bg.equals(RGBA.fromHex(theme.chipTeal)));
  assert.ok(span.fg.equals(RGBA.fromHex(theme.white)));
};
const pickerRowText = (row: number): string => setup.captureSpans().lines[row]!.spans
  .map((span) => span.text).join("").replace(/│/g, "").trim();
const assertCompletionHeaderStyle = (): void => {
  const span = setup.captureSpans().lines.flatMap((line) => line.spans)
    .find((candidate) => /commands · \d+/.test(candidate.text));
  assert.ok(span);
  assert.ok(span.fg.equals(RGBA.fromHex(theme.white)));
  assert.ok(span.bg.equals(RGBA.fromHex(theme.background.hex)));
};
const assertFocusedCompletionContrast = (): void => {
  const span = setup.captureSpans().lines.flatMap((line) => line.spans)
    .find((candidate) => candidate.text.includes("❯"));
  assert.ok(span);
  assert.ok(span.bg.equals(RGBA.fromHex(theme.chipTeal)));
  assert.ok(span.fg.equals(RGBA.fromHex(theme.white)));
};
const assertPickerFilterSpacing = (): void => {
  const lines = setup.captureSpans().lines;
  const filterRow = lines.findIndex((line) => line.spans.some((span) => span.text.includes("type to filter")));
  assert.ok(filterRow > 0);
  assert.notEqual(pickerRowText(filterRow - 1), "");
  assert.notEqual(pickerRowText(filterRow + 1), "");
};
const pickerScrollBox = (): ScrollBoxRenderable => {
  const box = setup.renderer.root.findDescendantById("picker-options");
  assert.ok(box instanceof ScrollBoxRenderable);
  return box;
};
const countNodes = (node: Renderable): number => 1 + node.getChildren().reduce((sum, child) => sum + countNodes(child), 0);
const assertBoundedPicker = (): void => {
  const box = pickerScrollBox();
  const nodes = box.content.getChildren().reduce((sum, child) => sum + countNodes(child), 0);
  assert.ok(nodes <= 2 * (box.viewport.height + 4) + 2, `${nodes} native nodes for ${box.viewport.height} visible rows`);
};
const assertNoticeOutsidePane = async (marginTop: number): Promise<void> => {
  const pane = (frame: string): string => frame.split("\n").slice(marginTop).join("\n");
  const before = pane(setup.captureCharFrame());
  const after = await settle(() => services.toast.info("Background status update ".repeat(20), { key: "overlay-notice" }));
  assert.equal(pane(after), before, "notifications must not cover the picker or pager body");
};
try {
  await setup.flush();
  for (const [width, height] of [[120, 40], [40, 20], [24, 10], [8, 4]]) {
    await settle(() => setup.resize(width!, height!));
    const picker = await settle(() => services.commands.dispatch({ name: "orchastrator" }));
    const size = overlaySize(width!, height!);
    if (width! >= 24) {
      assert.match(picker, /Orchestration/);
      const overlay = services.overlay.getState();
      assert.equal(overlay.kind, "picker");
      if (overlay.kind === "picker") {
        assertPickerTitle(overlay.request.title, size.width - 2);
        assert.deepEqual(overlay.request.options.map((option) => option.value), ["on", "off", "models", "strategy", "limit"]);
      }
      const border = picker.split("\n").findIndex((row) => row.includes("╭"));
      assert.equal(border, size.marginTop, picker);
      assert.equal(picker.split("\n")[border]!.indexOf("╭"), size.marginX, picker);
      assert.equal(picker.split("\n").filter((row) => row.includes("│")).length, size.height - 2, picker);
    }
    assert.equal(services.session.subagents.enabled, false);
    await settle(() => setup.mockInput.pressArrow("up"));
    await settle(() => setup.mockInput.pressEnter());
    assert.equal(services.session.subagents.enabled, true);
    assert.equal(services.overlay.getState().kind, "none");
    await settle(() => services.commands.dispatch({ name: "orchestrator" }));
    await settle(() => setup.mockInput.pressArrow("down"));
    await settle(() => setup.mockInput.pressEnter());
    assert.equal(services.session.subagents.enabled, false);
    await settle(() => services.toast.clear());

    let selected = "";
    const options = [{ value: "full", label: `rg --files ${"directory/".repeat(12)} --glob '*.ts'`, description: "Description with every word retained. ".repeat(10) + "END" }];
    await settle(() => services.overlay.openPicker({
      title: "Complete command",
      twoLine: true,
      options,
    }, (value) => { selected = value; services.overlay.close(); }));
    if (height! >= 10) assertPickerTitle("Complete command", size.width - 2);
    await assertNoticeOutsidePane(size.marginTop);
    const lines = layoutPickerOptions(options, size.width - 2, true)[0]!.lines;
    const frames = [setup.captureCharFrame()];
    assertBoundedPicker();
    for (let i = 0; i <= lines.length && !lines.every((line) => frames.some((frame) => frame.includes(line.text))); i++) {
      const frame = await settle(() => setup.mockInput.pressKey("\x1b[6~"), 5);
      frames.push(frame);
      assertBoundedPicker();
    }
    for (const line of lines) assert.ok(frames.some((frame) => frame.includes(line.text)), `${width}×${height} missing wrapped text: ${line.text}\n${frames.at(-1)}`);
    await settle(() => setup.mockInput.pressEnter());
    assert.equal(selected, "full");
    const command = `curl --request GET https://example.test/${"complete-path/".repeat(20)}?final=END`;
    const pager = await settle(() => services.overlay.openPager("Output", command, undefined, undefined, "plain"));
    await assertNoticeOutsidePane(size.marginTop);
    const commandLines = wrapPagerLine(command, Math.max(1, size.width - 4), { preserveWhitespace: true });
    const pagerFrames = [pager];
    for (let i = 0; i <= commandLines.length && !commandLines.every((line) => pagerFrames.some((frame) => frame.includes(line))); i++) {
      pagerFrames.push(await settle(() => setup.mockInput.pressKey("\x1b[6~"), 5));
    }
    for (const line of commandLines) assert.ok(pagerFrames.some((frame) => frame.includes(line)), `${width}×${height} missing command text: ${line}`);
    if (width! >= 100) {
      assert.equal((pager.match(/c:copy/g) ?? []).length, 1, pager);
      assert.equal((pager.match(/f:format/g) ?? []).length, 1, pager);
      assert.equal((pager.match(/r:raw/g) ?? []).length, 1, pager);
      evidence.push(picker, pager);
    }
    await settle(() => setup.mockInput.pressKey("\x1b[F"));
    if (width! >= 24) assert.match(setup.captureCharFrame(), /END/, setup.captureCharFrame());
    await settle(() => setup.mockInput.pressEscape());
    assert.equal(services.overlay.getState().kind, "none");
  }
  await settle(() => setup.resize(120, 40));
  await settle(() => services.overlay.openPager("Searchable", "alpha line\nbeta line\ngamma line", undefined, undefined, "plain"));
  assert.equal(services.focus.activeContext(), "pager");
  const searchBarFrame = await settle(() => setup.mockInput.pressKey("r", { ctrl: true }));
  assert.match(searchBarFrame, /ctrl\+R/, "ctrl+r must open the pager search bar while the pager overlay is active");
  assert.equal(services.focus.activeContext(), "pager", "transcript search must not steal ctrl+r from the pager");
  for (const char of "beta") await settle(() => setup.mockInput.pressKey(char), 5);
  const afterSubmit = await settle(() => setup.mockInput.pressEnter());
  assert.doesNotMatch(afterSubmit, / ctrl\+R /, "submitting the query closes the pager search bar");
  await settle(() => setup.mockInput.pressKey("r", { ctrl: true }));
  const afterEscape = await settle(() => setup.mockInput.pressEscape());
  assert.doesNotMatch(afterEscape, / ctrl\+R /, "escape closes the pager search bar");
  await settle(() => setup.mockInput.pressEscape());
  assert.equal(services.overlay.getState().kind, "none");
  for (const title of ["History", "Models · openai · live", "Providers", "Reasoning effort"]) {
    await settle(() => services.overlay.openPicker({
      title,
      historyStyle: title === "History",
      options: [{ value: "one", label: "First option" }],
    }, () => services.overlay.close()));
    assertPickerTitle(title, overlaySize(120, 40).width - 2);
    evidence.push(setup.captureCharFrame());
    await settle(() => services.overlay.close());
  }
  await settle(() => services.overlay.openPicker({
    title: "Picker spacing",
    twoLine: true,
    options: [
      { value: "first", label: "First option", description: "First description" },
      { value: "second", label: "Second option", description: "Second description" },
      { value: "third", label: "Third option", description: "Third description" },
    ],
  }, () => services.overlay.close()));
  assertPickerFocusContrast("First option");
  assertPickerFocusContrast("First description");
  assertRowBackground("type to filter", theme.background.hex);
  assertRowBackground("Second option", theme.rowB);
  assertRowBackground("Second description", theme.rowB);
  assertRowBackground("Third option", theme.background.hex);
  assertRowBackground("Third description", theme.background.hex);
  assertRowBackground("esc close", theme.background.hex);
  assertPickerFilterSpacing();
  const spacingRows = setup.captureCharFrame().split("\n");
  const firstDescription = spacingRows.findIndex((row) => row.includes("First description"));
  const secondOption = spacingRows.findIndex((row) => row.includes("Second option"));
  assert.notEqual(pickerRowText(firstDescription + 1), "");
  assert.equal(secondOption, firstDescription + 1);
  evidence.push(setup.captureCharFrame());
  await settle(() => services.overlay.close());
  const largeOptions = Array.from({ length: 10000 }, (_, index) => ({
    value: String(index), label: `Option ${index}`, description: `Description ${index}\nFull details ${index}`,
  }));
  await settle(() => services.overlay.openPicker({ title: "Large list", twoLine: true, options: largeOptions }, () => services.overlay.close()));
  assert.equal(pickerScrollBox().scrollHeight, 30000);
  assertBoundedPicker();
  assert.match(await settle(() => setup.mockInput.pressKey("\x1b[F")), /Option 9999/);
  assertBoundedPicker();
  assert.match(await settle(() => setup.mockInput.pressKey("\x1b[H")), /Option 0/);
  await settle(() => setup.mockInput.pressKey("\x1b[6~"));
  assert.ok(pickerScrollBox().scrollTop > 0);
  assertBoundedPicker();
  assert.match(await settle(() => pickerScrollBox().scrollTo(15000)), /Option 5000/);
  assertBoundedPicker();
  const beforeWheel = pickerScrollBox().scrollTop;
  await settle(() => setup.mockMouse.scroll(10, 10, "down"));
  assert.ok(pickerScrollBox().scrollTop > beforeWheel);
  assertBoundedPicker();
  await settle(() => setup.resize(24, 10));
  assertBoundedPicker();
  await settle(() => setup.mockInput.pressKey("z"));
  assert.match(setup.captureCharFrame(), /no matches/);
  assertBoundedPicker();
  await settle(() => setup.mockInput.pressKey("\x15"));
  assertBoundedPicker();
  await settle(() => services.overlay.close());

  await settle(() => setup.resize(80, 16));
  let tallSelected = false;
  await settle(() => services.overlay.openPicker({
    title: "Tall option", twoLine: true,
    options: [{ value: "tall", label: "One option", description: Array.from({ length: 10000 }, (_, index) => `Detail ${index}`).join("\n") + "\nLAST DETAIL" }],
  }, () => { tallSelected = true; services.overlay.close(); }));
  assertBoundedPicker();
  assert.match(await settle(() => pickerScrollBox().scrollTo(5000)), /Detail 4999/);
  assertBoundedPicker();
  assert.match(await settle(() => pickerScrollBox().scrollTo(pickerScrollBox().scrollHeight)), /LAST DETAIL/);
  assertBoundedPicker();
  await settle(() => setup.mockInput.pressEnter());
  assert.equal(tallSelected, true);

  for (const toast of services.toast.getToasts()) {
    if (toast.key === "overlay-notice") services.toast.dismiss(toast.id);
  }
  const secretAnswer = services.overlay.openSecret({
    title: "New custom provider · base URL",
    prompt: "Paste the base URL, e.g. https://api.example.com/v1",
    reveal: true,
  });
  const secretFrame = await settle();
  assert.ok(secretFrame.includes("▎"), "revealed secret input must show a visible text caret");
  await settle(() => setup.mockInput.pressKey("h"));
  assert.ok(setup.captureCharFrame().includes("h▎"), "caret must follow typed input");
  await settle(() => setup.mockInput.pressKey("i"));
  await settle(() => setup.mockInput.pressKey("\x1b[D"));
  assert.ok(setup.captureCharFrame().includes("h▎i"), "left arrow must move the caret into the text");
  await settle(() => setup.mockInput.pressKey("\x1b[3~"));
  assert.ok(setup.captureCharFrame().includes("h▎"), "delete must remove the character under the caret");
  await settle(() => setup.mockInput.pressKey("\x1b[H"));
  assert.ok(setup.captureCharFrame().includes("▎h"), "home must move the caret to the start");
  await settle(() => setup.mockInput.pressKey("x"));
  assert.ok(setup.captureCharFrame().includes("x▎h"), "typing must insert at the caret");
  await settle(() => setup.mockInput.pressKey("\x7f"));
  assert.ok(setup.captureCharFrame().includes("▎h"), "backspace must remove the character before the caret");
  await settle(() => setup.mockInput.pressKey("\x1b[F"));
  await settle(() => setup.mockInput.pressKey("s"));
  assert.ok(setup.captureCharFrame().includes("hs▎"), "end must move the caret to the tail");
  await settle(() => setup.mockInput.pressEscape());
  assert.equal(await secretAnswer, undefined);
  assert.equal(services.overlay.getState().kind, "none");

  const reviewedSecret = services.overlay.openSecret({
    title: "Administrator access",
    prompt: "Enter your password for sudo",
    review: { title: "Review operation", body: "sudo complete command --with-args" },
  });
  const secretPromptFrame = await settle();
  assert.match(secretPromptFrame, /ctrl\+O view operation/, "secret prompt must advertise the review shortcut");
  await settle(() => setup.mockInput.pressKey("v"));
  await settle(() => setup.mockInput.pressKey("a"));
  await settle(() => setup.mockInput.pressKey("u"));
  await settle(() => setup.mockInput.pressKey("l"));
  await settle(() => setup.mockInput.pressKey("t"));
  const reviewFrame = await settle(() => setup.mockInput.pressKey("o", { ctrl: true }));
  assert.equal(services.overlay.getState().kind, "pager");
  assert.match(reviewFrame, /sudo complete command --with-args/);
  assert.doesNotMatch(reviewFrame, /vault/);
  await settle(() => setup.mockInput.pressEscape());
  assert.equal(services.overlay.getState().kind, "secret");
  await settle(() => setup.mockInput.pressEnter());
  assert.equal(await reviewedSecret, "vault");
  assert.equal(services.overlay.getState().kind, "none");

  const reviewedConfirm = services.overlay.openConfirm({
    kind: "tool",
    prompt: "Run command?",
    review: { title: "Review operation", body: "complete command confirmation" },
  });
  const confirmPromptFrame = await settle();
  assert.match(confirmPromptFrame, /ctrl\+O view operation/, "confirm prompt must advertise the review shortcut");
  const confirmReviewFrame = await settle(() => setup.mockInput.pressKey("o", { ctrl: true }));
  assert.equal(services.overlay.getState().kind, "pager");
  assert.match(confirmReviewFrame, /complete command confirmation/);
  await settle(() => setup.mockInput.pressEscape());
  assert.equal(services.overlay.getState().kind, "confirm");
  await settle(() => setup.mockInput.pressKey("y"));
  assert.equal(await reviewedConfirm, true);

  await settle(() => setup.resize(120, 40));

  const planGoal = "PENDING-REVIEW-PLAN-GOAL";
  const planWithTasks = (taskTitles: string[]) =>
    createPlan({
      sessionId: services.session.sessionId,
      goal: planGoal,
      detail: "",
      taskTitles,
    });
  await settle(
    () => services.plan.observe({
      type: "plan-updated",
      id: "plan-update-1",
      version: 1,
      sequence: 1,
      sessionId: services.session.sessionId,
      timestamp: Date.now(),
      payload: {
        planId: services.session.sessionId,
        plan: planWithTasks(["one", "two"]),
      },
    } as never),
    120,
  );
  assert.ok(
    (await settlesUntil((frame) => frame.includes(planGoal))).includes(planGoal),
    "an active plan should surface the tasks pane the first time",
  );
  const hiddenTasksFrame = await settle(() => setup.mockInput.pressKey("h", { ctrl: true }), 700);
  assert.ok(!hiddenTasksFrame.includes(planGoal), "ctrl+h must hide the tasks pane");

  await settle(
    () => services.plan.observe({
      type: "plan-updated",
      id: "plan-update-2",
      version: 1,
      sequence: 2,
      sessionId: services.session.sessionId,
      timestamp: Date.now(),
      payload: {
        planId: services.session.sessionId,
        plan: planWithTasks(["one", "two", "three"]),
      },
    } as never),
    560,
  );
  const afterUpdateFrame = await settlesUntil((frame) => frame.includes(planGoal), 6);
  assert.ok(
    !afterUpdateFrame.includes(planGoal),
    "a plan update must not resurrect the tasks pane the user hid",
  );
  await settle(() => setup.mockInput.pressKey("h", { ctrl: true }), 700);
  assert.ok(
    (await settlesUntil((frame) => frame.includes(planGoal))).includes(planGoal),
    "ctrl+h must show the tasks pane again",
  );

  const slashMenu = await settle(() => setup.mockInput.pressKey("/"));
  assert.equal(services.overlay.getState().kind, "none");
  assertCompletionHeaderStyle();
  assertFocusedCompletionContrast();
  const suggestions = services.commands.suggestions("/");
  assertRowBackground(`/${suggestions[1]!.name} `, theme.rowB);
  assertRowBackground(`/${suggestions[2]!.name} `, theme.background.hex);
  assertRowBackground("more matches", theme.background.hex);
  assert.match(slashMenu, /commands ·/);
  const slashRows = slashMenu.split("\n");
  const menuTop = slashRows.findIndex((line) => /commands · \d+/.test(line));
  const menuBottom = slashRows.findIndex((line, index) => index > menuTop && line.includes("╰"));
  assert.ok(menuTop > 1 && menuBottom > menuTop && menuBottom - menuTop < 20, slashMenu);
  if (process.env.CLAI_OVERLAY_EVIDENCE) await writeFile(process.env.CLAI_OVERLAY_EVIDENCE, evidence.join("\n\n"));
  console.log("Native expanded overlays passed: geometry, wrapping, scrolling, hints, and default-on agent inspection");
} finally {
  await act(async () => { services.dispose(); setup.renderer.destroy(); });
  await setup.renderer.idle();
}
