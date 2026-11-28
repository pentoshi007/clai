import { afterEach, describe, expect, it, vi } from "vitest";
import {
  asMessageId,
  asSessionId,
  asTurnId,
} from "../../../src/app/events/app-event.js";
import {
  createCountingIdFactory,
  EventSequencer,
} from "../../../src/app/events/sequencer.js";
import type { ActionId } from "../../../src/ui-core/actions/action-id.js";
import { keyEvent, type MouseEvent } from "../../../src/classic/input/key-event.js";
import { layoutEditor } from "../../../src/classic/chrome/editor-view.js";
import type { FeedBlock } from "../../../src/classic/feed/feed-blocks.js";
import { planTranscriptWindow } from "../../../src/classic/feed/transcript-window.js";
import { TranscriptViewport } from "../../../src/classic/feed/transcript-viewport.js";
import { renderMarkdownLines } from "../../../src/ui-core/rendering/render-markdown-lines.js";
import { stripAnsi } from "../../../src/classic/render/measure.js";
import { createHarness, type Harness } from "./harness.js";

let harness: Harness | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

const KEY = { text: "" };

function mouse(overrides: Partial<MouseEvent>): MouseEvent {
  return {
    button: "left",
    x: 0,
    y: 0,
    release: false,
    drag: false,
    scroll: undefined,
    ctrl: false,
    alt: false,
    shift: false,
    ...overrides,
  };
}

function act(action: ActionId, chord = ""): void {
  harness!.wiring.actions.handle(action, chord, KEY);
}

interface SeededTurn {
  readonly userId: string;
  readonly assistantId: string;
}

function fakeFeed(
  lastItemId: string,
  geometry: { totalRows?: number; viewportRows?: number } = {},
): never {
  const totalRows = geometry.totalRows ?? 1;
  const viewportRows = geometry.viewportRows ?? totalRows;
  const offset = Math.min(harness!.wiring.liveOffsetValue, Math.max(0, totalRows - viewportRows));
  const rows = Array.from({ length: Math.min(totalRows, viewportRows) }, (_, i) => ({
    key: `r${i}`,
    line: "",
    block: { itemId: lastItemId },
  }));
  return {
    columns: 96,
    generation: harness!.wiring.feedGenerationValue,
    navigationVersion: harness!.wiring.feedNavigationVersion,
    requestedOffset: harness!.wiring.liveOffsetValue,
    blocks: [{ itemId: lastItemId }],
    window: {
      rows,
      height: rows.length,
      totalRows,
      maxOffset: Math.max(0, totalRows - viewportRows),
      offset,
      scrollAbove: Math.max(0, totalRows - viewportRows - offset),
      scrollBelow: offset,
      viewportRows,
      firstItemId: lastItemId,
      lastItemId,
      visibleItemIds: new Set([lastItemId]),
    },
  } as never;
}

function seedTurn(): SeededTurn {
  const seq = new EventSequencer(
    asSessionId("sess-classic"),
    createCountingIdFactory("e"),
  );
  const turnId = asTurnId("turn-1");
  harness!.emit(seq.build("turn-started", { prompt: "hello there" }, turnId));
  harness!.emit(seq.build("assistant-delta", { text: "general answer" }, turnId));
  harness!.emit(
    seq.build(
      "assistant-message",
      { messageId: asMessageId("m-1"), text: "general answer" },
      turnId,
    ),
  );
  const state = harness!.services.transcript.getState();
  const userId = state.order.find((id) => state.byId.get(id)?.kind === "user");
  const assistantId = state.order.find(
    (id) => state.byId.get(id)?.kind === "assistant",
  );
  expect(userId).toBeDefined();
  expect(assistantId).toBeDefined();
  return { userId: userId!, assistantId: assistantId! };
}

describe("feed world remapping (03-RENDER-MODEL §10)", () => {
  it("redirects scrolling to terminal scrollback while the tail is not clipped", () => {
    harness = createHarness();
    act("transcript.scroll-up");
    const messages = harness.toastTexts().join(" ");
    expect(messages).toContain("Ctrl+R");
  });

  it("emits the scrollback hint only once", () => {
    harness = createHarness();
    act("transcript.scroll-up");
    act("transcript.scroll-down");
    act("transcript.page-up");
    act("transcript.page-down");
    const hints = harness
      .toastTexts()
      .filter((text) => text.includes("Ctrl+R"));
    expect(hints).toHaveLength(1);
  });

  it("points transcript.top at search and history instead of scrolling", () => {
    harness = createHarness();
    act("transcript.top");
    expect(harness.toastTexts().join(" ")).toContain("Ctrl+D");
  });

  it("treats transcript.bottom as a no-op because classic follows the tail", () => {
    harness = createHarness();
    const before = harness.wiring.getSnapshot();
    act("transcript.bottom");
    const after = harness.wiring.getSnapshot();
    expect(after.liveOffset).toBe(before.liveOffset);
    expect(harness.toastTexts()).toHaveLength(0);
    expect(harness.services.overlay.getState().kind).toBe("none");
  });

  it("opens transcript find and captures transcript-search focus", () => {
    harness = createHarness();
    act("transcript.search", "ctrl+r");
    expect(harness.wiring.find.getSnapshot()).toMatchObject({ open: true, editing: true });
    expect(harness.wiring.panels.isOpen()).toBe(false);
    expect(harness.services.focus.activeContext()).toBe("transcript-search");
  });

  it("restores focus when transcript find closes", () => {
    harness = createHarness();
    act("transcript.search", "ctrl+r");
    expect(harness.wiring.closePanel()).toBe(true);
    expect(harness.wiring.find.getSnapshot().open).toBe(false);
    expect(harness.services.focus.activeContext()).toBe("composer");
  });

  it("opens transcript find with Ctrl+R from every focus region", () => {
    for (const region of ["composer", "transcript", "plan"] as const) {
      harness?.dispose();
      harness = createHarness();
      harness.services.focus.focusRegion(region);
      harness.wiring.handleData("\x12");
      expect(harness.wiring.find.getSnapshot().editing, region).toBe(true);
      expect(harness.services.focus.activeContext(), region).toBe("transcript-search");
    }
  });

  it("toggles thinking globally and reports the new state", () => {
    harness = createHarness();
    act("transcript.toggle-thinking", "ctrl+t");
    expect(harness.services.transcript.getState().expandThinkingGlobal).toBe(true);
    expect(harness.toastTexts().join(" ")).toContain("Thinking");
  });

  it("falls back to the shared /output flow when no output card exists", async () => {
    harness = createHarness();
    const dispatch = vi.spyOn(harness.services.commands, "dispatch");
    act("transcript.toggle-output", "ctrl+o");
    await Promise.resolve();
    expect(dispatch).toHaveBeenCalled();
    expect(dispatch.mock.calls[0]?.[0]?.name).toBe("output");
  });

  it("expands an inline-expandable block instead of opening a pager", () => {
    harness = createHarness();
    const seq = new EventSequencer(
      asSessionId("sess-classic"),
      createCountingIdFactory("e"),
    );
    const turnId = asTurnId("turn-thinking");
    harness.emit(seq.build("turn-started", { prompt: "think" }, turnId));
    harness.emit(seq.build("thinking-delta", { text: "reasoning trace" }, turnId));
    const state = harness.services.transcript.getState();
    const thinkingId = state.order.find(
      (id) => state.byId.get(id)?.kind === "thinking",
    );
    expect(thinkingId).toBeDefined();
    harness.wiring.observeFeed(fakeFeed(thinkingId!));
    act("transcript.expand-toggle");
    expect(
      harness.services.transcript.getState().itemOverrides.has(thinkingId!),
    ).toBe(true);
    expect(harness.services.overlay.getState().kind).toBe("none");
  });

  it("opens a response block in a pager rather than overriding it", () => {
    harness = createHarness();
    const { assistantId } = seedTurn();
    harness.wiring.observeFeed(fakeFeed(assistantId));
    act("transcript.expand-toggle");
    expect(harness.services.overlay.getState().kind).toBe("pager");
  });

  it("does not rebuild the semantic document during streaming bursts", () => {
    vi.useFakeTimers();
    harness = createHarness();
    const seq = new EventSequencer(
      asSessionId("sess-classic"),
      createCountingIdFactory("e"),
    );
    const turnId = asTurnId("turn-burst");
    harness.emit(seq.build("turn-started", { prompt: "burst" }, turnId));
    const setDocument = vi.spyOn(harness.services.selection, "setDocument");

    for (let index = 0; index < 100; index += 1) {
      harness.emit(seq.build("assistant-delta", { text: `token-${index} ` }, turnId));
    }
    vi.advanceTimersByTime(16);

    expect(setDocument).not.toHaveBeenCalled();
    harness.dispose();
    harness = undefined;
    vi.useRealTimers();
  });

  it("selects the latest transcript through the selection controller", () => {
    harness = createHarness();
    seedTurn();
    const selectAll = vi.spyOn(harness.services.selection, "selectAll");
    act("selection.select-all");
    expect(selectAll).toHaveBeenCalledWith("transcript");
    expect(harness.services.selection.selectedText()).toContain("general answer");
  });

  it("copies the latest transcript through the clipboard port", async () => {
    harness = createHarness();
    seedTurn();
    const write = vi.spyOn(harness.services.ports.clipboard, "writeText");
    act("selection.copy", "ctrl+shift+c");
    await vi.waitFor(() => expect(write).toHaveBeenCalled());
    expect(write.mock.calls[0]?.[0]).toContain("hello there");
    expect(write.mock.calls[0]?.[0]).toContain("general answer");
  });

  it("continues an existing draft when printable input arrives from transcript focus", async () => {
    harness = createHarness();
    harness.wiring.composer.setText("partial ");
    harness.services.focus.focusRegion("transcript");

    harness.wiring.router.handle({ type: "key", key: keyEvent("r", {}, "remaining") });

    expect(harness.services.focus.activeContext()).toBe("composer");
    await vi.waitFor(() =>
      expect(harness!.wiring.getSnapshot().composer.state.text).toBe("partial remaining"),
    );
  });

  it.each(["transcript", "composer", "without a drag packet"])("copies one mouse selection when released over %s", async (releaseTarget) => {
    harness = createHarness();
    const block: FeedBlock = {
      key: "0:a",
      itemId: "a",
      kind: "assistant",
      open: false,
      lines: ["alpha bravo", "charlie delta"],
      turnId: undefined,
      sequence: 0,
    };
    const window = planTranscriptWindow([block], 2, 0);
    harness.wiring.observeFeed({
      columns: 96,
      generation: harness.wiring.feedGenerationValue,
      navigationVersion: harness.wiring.feedNavigationVersion,
      requestedOffset: harness.wiring.liveOffsetValue,
      blocks: [block],
      window,
    } as never);
    harness.wiring.setTranscriptSelectionGeometry({ left: 2, top: 1 });
    const write = vi.spyOn(harness.services.ports.clipboard, "writeText");
    const draft = { text: "draft", cursor: 0 };
    harness.wiring.observeComposer({ state: draft, layout: layoutEditor(draft, 40), scrollTop: 0, height: 1 });
    harness.wiring.composerPointerGeometry = { left: 2, top: 3 };

    harness.wiring.handleMouse(mouse({ x: 3, y: 1 }));
    if (releaseTarget !== "without a drag packet") {
      harness.wiring.handleMouse(mouse({ x: 6, y: 1, drag: true }));
    }
    expect(write).not.toHaveBeenCalled();
    const release = mouse({ x: 6, y: releaseTarget === "composer" ? 3 : 1, release: true });
    harness.wiring.handleMouse(release);
    harness.wiring.handleMouse(release);
    expect(write).toHaveBeenCalledExactlyOnceWith(releaseTarget === "composer" ? "lpha bravo\ncharl" : "lpha");
    expect(harness.services.selection.getState().dragging).toBe(false);
    await vi.waitFor(() => expect(harness!.toastTexts()).toContain("Copied selection"));
    expect(harness.services.focus.activeContext()).toBe("composer");
    harness.wiring.router.handle({ type: "key", key: keyEvent("x", {}, "x") });
    await vi.waitFor(() => expect(harness!.wiring.getSnapshot().composer.state.text).toBe("x"));

    write.mockClear();
    harness.wiring.handleMouse(mouse({ x: 4, y: 2 }));
    harness.wiring.handleMouse(mouse({ x: 4, y: 2, release: true }));
    await Promise.resolve();
    expect(write).not.toHaveBeenCalled();
  });

  it("copies only the pressed table cell when a drag crosses into other columns", async () => {
    harness = createHarness();
    const lines = renderMarkdownLines(
      "| Feature | Classic | OpenTUI |\n| --- | --- | --- |\n| Selection | a long description of how selection works today | `works` fine |",
      { width: 58, colorMode: "truecolor" },
    ).map((line, index) => `${index === 0 ? "• " : "  "}${line}`);
    const block: FeedBlock = { key: "0:a", itemId: "a", kind: "assistant", open: false, lines, turnId: undefined, sequence: 0 };
    const window = planTranscriptWindow([block], lines.length, 0);
    harness.wiring.observeFeed({ columns: 96, generation: harness.wiring.feedGenerationValue, navigationVersion: harness.wiring.feedNavigationVersion, requestedOffset: harness.wiring.liveOffsetValue, blocks: [block], window } as never);
    harness.wiring.setTranscriptSelectionGeometry({ left: 0, top: 0 });
    const write = vi.spyOn(harness.services.ports.clipboard, "writeText");
    const plain = lines.map(stripAnsi);
    const y = plain.findIndex((line) => line.includes("a long"));
    const x = plain[y]!.indexOf("a long");
    harness.wiring.handleMouse(mouse({ x, y }));
    harness.wiring.handleMouse(mouse({ x: plain[y]!.length - 2, y: y + 1, drag: true }));
    harness.wiring.handleMouse(mouse({ x: plain[y]!.length - 2, y: y + 1, release: true }));
    await vi.waitFor(() => expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^a long description/)));
    expect(write.mock.calls[0]![0]).not.toMatch(/works fine|│/);
  });

  it("keeps selecting while a drag autoscrolls above and below the viewport", () => {
    vi.useFakeTimers();
    harness = createHarness();
    const block: FeedBlock = {
      key: "0:a",
      itemId: "a",
      kind: "assistant",
      open: false,
      lines: Array.from({ length: 20 }, (_, index) => `line-${index}`),
      turnId: undefined,
      sequence: 0,
    };
    const window = planTranscriptWindow([block], 5, 5);
    harness.wiring.observeFeed({ columns: 96, generation: harness.wiring.feedGenerationValue, navigationVersion: harness.wiring.feedNavigationVersion, requestedOffset: harness.wiring.liveOffsetValue, blocks: [block], window } as never);
    harness.wiring.setTranscriptSelectionGeometry({ left: 0, top: 2 });
    harness.wiring.handleMouse(mouse({ x: 0, y: 3 }));
    harness.wiring.handleMouse(mouse({ x: 4, y: 2, drag: true }));
    vi.advanceTimersByTime(120);
    expect(harness.wiring.getSnapshot().liveOffset).toBeGreaterThan(5);
    expect(harness.services.selection.getState().dragging).toBe(true);

    harness.wiring.handleMouse(mouse({ x: 4, y: 8, drag: true }));
    vi.advanceTimersByTime(120);
    expect(harness.wiring.getSnapshot().liveOffset).toBeLessThanOrEqual(harness.wiring.maxLiveOffset);
    harness.wiring.handleMouse(mouse({ x: 4, y: 8, release: true }));
    expect(harness.wiring.selectionAutoScrollTimer).toBeUndefined();
    vi.useRealTimers();
  });

  it("scrolls internally once the transcript overflows the viewport", async () => {
    harness = createHarness();
    const { userId, assistantId } = seedTurn();
    harness.wiring.observeFeed(fakeFeed(assistantId, { totalRows: 40, viewportRows: 12 }));
    act("transcript.scroll-up");
    await vi.waitFor(() =>
      expect(harness!.wiring.getSnapshot().liveOffset).toBeGreaterThan(0),
    );
    expect(harness.toastTexts().join(" ")).not.toContain("Ctrl+R");
    harness.wiring.scrollFeed(-Number.MAX_SAFE_INTEGER);
    await vi.waitFor(() =>
      expect(harness!.wiring.getSnapshot().liveOffset).toBe(0),
    );
  });

  it("pins the viewport to the same rows while content grows, until scrolled home", async () => {
    harness = createHarness();
    seedTurn();
    const viewport = new TranscriptViewport();
    const observe = (height: number) => {
      const block: FeedBlock = { key: "a", itemId: "a", kind: "assistant", open: false, lines: Array.from({ length: height }, (_, index) => `row ${index}`), turnId: undefined, sequence: 0 };
      const input = { columns: 96, generation: harness!.wiring.feedGenerationValue, navigationVersion: harness!.wiring.feedNavigationVersion, offset: harness!.wiring.liveOffsetValue };
      const window = viewport.plan([block], 10, input);
      harness!.wiring.observeFeed({ ...input, requestedOffset: input.offset, blocks: [block], window } as never);
      return window;
    };
    observe(40);
    harness.wiring.scrollFeed(5);
    const paused = observe(40);
    const grown = observe(46);
    expect(grown.rows[0]!.key).toBe(paused.rows[0]!.key);
    await vi.waitFor(() => expect(harness!.wiring.getSnapshot().liveOffset).toBe(11));
    harness.wiring.scrollFeed(-Number.MAX_SAFE_INTEGER);
    expect(observe(50).offset).toBe(0);
  });

  it("does not apply an older offset correction after a new navigation command", () => {
    harness = createHarness();
    harness.wiring.observeFeed(fakeFeed("a", { totalRows: 100, viewportRows: 10 }));
    const version = harness.wiring.feedNavigationVersion;
    harness.wiring.scrollFeed(5);
    harness.wiring.observeFeed({
      columns: 96,
      generation: harness.wiring.feedGenerationValue,
      navigationVersion: version,
      requestedOffset: 5,
      blocks: [],
      window: { totalRows: 100, maxOffset: 90, offset: 25, viewportRows: 10 },
    } as never);
    expect(harness.wiring.liveOffsetValue).toBe(5);
  });
});
