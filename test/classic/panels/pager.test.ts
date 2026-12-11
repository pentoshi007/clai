import { describe, expect, it, vi } from "vitest";
import {
  panelBodyHeight,
  panelBodyWidth,
  panelFrameRows,
} from "../../../src/classic/panels/panel-frame.js";
import { displayWidth, stripAnsi } from "../../../src/classic/render/measure.js";
import { syntaxColor } from "../../../src/ui-core/rendering/file-diff-view.js";
import { createInkTheme } from "../../../src/classic/render/ink-theme.js";
import { buildSubagentFeed, subagentFeedEntries, subagentFeedText, type SubagentSpan } from "../../../src/ui-core/rendering/subagent-feed.js";
import type { SubagentRun } from "../../../src/agent/subagents/types.js";
import {
  pagerKey,
  pagerLines,
  pagerView,
  resolvePagerMarkdownMode,
  PAGER_INITIAL_STATE,
  type PagerPanelState,
} from "../../../src/classic/panels/pager-panel.js";
import { colorInk, createHarness, ink, rowsOf } from "./harness.js";
import type { ArtifactPagerSource } from "../../../src/ui-core/rendering/artifact-pager-source.js";

const BODY = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n");
const SEARCH_MATCH_OPEN = colorInk.style("\u0000", { bg: "searchMatch", fg: "searchMatchText" }).split("\u0000")[0]!;
const SEARCH_ACTIVE_OPEN = colorInk.style("\u0000", { bg: "searchActive", fg: "searchActiveText", bold: true }).split("\u0000")[0]!;

function render(state: PagerPanelState, rows = 8, columns = 80, live = false) {
  const lines = pagerLines(BODY, columns, rows, state.format);
  const frame = pagerView({ ink, columns, rows, title: "shell.exec · npm test", lines, state, live });
  return { frame, lines, rows: rowsOf(panelFrameRows(frame).rows) };
}

function press(state: PagerPanelState, chord: string, text?: string, rows = 8) {
  return pagerKey({
    state,
    chord,
    text,
    lines: pagerLines(BODY, 80, rows, state.format),
    rows,
    live: false,
    body: BODY,
  });
}

describe("pager rows", () => {
  it.each(["raw", "formatted"] as const)("keeps styled input colors on wrapped ANSI rows across the full body width in %s mode", (format) => {
    const command = colorInk.style(`→ Shell npm run test --coverage --reporter=json --outputFile=${"long-path/".repeat(14)}final.json`, { fg: "inputBorder" });
    const lines = pagerLines(command, 40, 20, format, true);
    expect(lines.length).toBeGreaterThan(2);
    const input = colorInk.style("x", { fg: "inputBorder" });
    const opener = input.slice(0, input.indexOf("x"));
    for (const line of lines) {
      expect(line).toContain(opener);
      expect(displayWidth(line)).toBeLessThanOrEqual(panelBodyWidth(40));
    }
    if (format === "raw") expect(Math.max(...lines.map(displayWidth))).toBe(panelBodyWidth(40));
    expect(stripAnsi(lines.join(""))).toContain("final.json");
  });

  it("renders subagent feeds like the classic transcript when formatted and as plain text when raw", () => {
    const run: SubagentRun = {
      id: "agent", parentSessionId: "parent", title: "Agent", prompt: "Inspect", cwd: "/repo",
      provider: "openai", model: "test", attempt: 1, status: "completed", createdAt: 1, updatedAt: 1,
      events: [
        { sequence: 1, timestamp: 1, kind: "tool", text: 'Calling fs.read: {"path":"src/index.ts"}' },
        { sequence: 2, timestamp: 1, kind: "tool", text: "Success: 1: body" },
        { sequence: 3, timestamp: 1, kind: "tool", text: 'Calling web.fetch: {"url":"https://example.test"}' },
        { sequence: 4, timestamp: 1, kind: "tool", text: "Error: offline" },
      ],
    };
    const feed = buildSubagentFeed(run, subagentFeedEntries(run), 1);
    const body = subagentFeedText(feed);
    const subagent = { feed, paint: (span: SubagentSpan) => colorInk.style(span.text, span) };
    const formatted = pagerLines(body, 100, 20, "formatted", false, colorInk, undefined, subagent).join("\n");
    expect(formatted).toContain(colorInk.style("Explored", { fg: "success", bold: true }));
    expect(formatted).toContain(colorInk.style("src/index.ts", { fg: "inputBorder" }));
    expect(formatted).toContain(colorInk.style("Opened", { fg: "diffDel", bold: true }));
    expect(stripAnsi(formatted)).toContain("● Opened https://example.test · failed\n  └ offline");
    const raw = pagerLines(body, 100, 20, "raw", false, colorInk, undefined, subagent);
    expect(raw.map((line) => stripAnsi(line).trim())).toEqual(body.split("\n").map((line) => line.trim()));
    expect(raw.join("\n")).toContain(colorInk.style("✗ Opened", { fg: "diffDel", bold: true }));
    expect(raw.join("\n")).toContain(colorInk.style("  └ offline", { fg: "diffDel" }));
  });

  it("adds a blank row before the unnumbered content except in tiny panes", () => {
    const { rows } = render(PAGER_INITIAL_STATE);
    expect(rows[1]).toMatch(/^│ +│$/);
    expect(rows[2]).toMatch(/^│ line 1/);
    expect(render(PAGER_INITIAL_STATE, 4).rows[1]).toMatch(/^│ line 1/);
    const short = pagerView({
      ink,
      columns: 80,
      rows: 20,
      title: "t",
      lines: pagerLines("a\nb", 80, 20, PAGER_INITIAL_STATE.format),
      state: PAGER_INITIAL_STATE,
    });
    expect(rowsOf(panelFrameRows(short).rows)[2]).toMatch(/^│ a /);
    expect(rowsOf(panelFrameRows(short).rows).join("\n")).not.toContain("▎");
  });

  it("matches Codex diff signs and row fills while preserving code syntax colors", () => {
    const diff = ["  1 │ + const added = 1", "  1 │ - const removed = 1"].join("\n");
    const lines = pagerLines(diff, 80, 8, "raw", false, undefined, {
      path: "example.ts",
      ink: colorInk,
    });
    expect(lines.join("\n")).toContain(colorInk.fg("diffAdd", "│ "));
    expect(lines.join("\n")).toContain(colorInk.fg("diffDel", "│ "));
    expect(lines.join("\n")).toContain(colorInk.hex(syntaxColor("keyword", colorInk.theme), "const"));
    expect(stripAnsi(lines.join("\n"))).toContain("│ const added = 1");
    expect(stripAnsi(lines.join("\n"))).toContain("│ const removed = 1");
    const addBackground = colorInk.band("X", 1, { bg: "diffAddBg" }).split("X")[0]!;
    const delBackground = colorInk.band("X", 1, { bg: "diffDelBg" }).split("X")[0]!;
    expect(lines.join("\n")).toContain(addBackground);
    expect(lines.join("\n")).toContain(delBackground);
  });

  it("shows Codex-style added and removed row fills in 256-color terminals", () => {
    const ansi256Ink = createInkTheme({ themeHint: "dark", colorMode: "256", unicode: true });
    const diff = ["  1 │ + const added = 1", "  1 │ - const removed = 1"].join("\n");
    const lines = pagerLines(diff, 80, 8, "raw", false, undefined, {
      path: "example.ts",
      ink: ansi256Ink,
    });
    expect(stripAnsi(lines.join("\n"))).toContain("│ const added = 1");
    expect(stripAnsi(lines.join("\n"))).toContain("│ const removed = 1");
    expect(lines.join("\n")).toContain(ansi256Ink.band("X", 1, { bg: "diffAddBg" }).split("X")[0]!);
    expect(lines.join("\n")).toContain(ansi256Ink.band("X", 1, { bg: "diffDelBg" }).split("X")[0]!);
  });

  it("shows no position marker and counts the last visible row over total", () => {
    const { frame, rows } = render({ ...PAGER_INITIAL_STATE, caret: 2, top: 0 });
    expect(frame.counter).toBe("5/12");
    expect(rows[4]).toMatch(/^│ line 3/);
    expect(rows.join("\n")).not.toContain("▎");
    expect(render({ ...PAGER_INITIAL_STATE, caret: 11, top: 6 }).frame.counter).toBe("12/12");
  });

  it("carries the format tag and the follow tag", () => {
    expect(render(PAGER_INITIAL_STATE).frame.tags).toEqual(["md"]);
    expect(render({ ...PAGER_INITIAL_STATE, format: "raw" }).frame.tags).toEqual(["raw"]);
    expect(
      render({ ...PAGER_INITIAL_STATE, follow: true }, 8, 80, true).frame.tags,
    ).toEqual(["md", "follow"]);
  });

  it("offers the follow hint only for live sources", () => {
    expect(render(PAGER_INITIAL_STATE).frame.hints).not.toContain("l follow");
    expect(render(PAGER_INITIAL_STATE, 8, 80, true).frame.hints).toContain("l follow");
  });

  it("starts with the requested or detected markdown mode", () => {
    const markdown = "# Heading\n\n**bold** text";
    expect(PAGER_INITIAL_STATE.format).toBe("formatted");
    expect(resolvePagerMarkdownMode(markdown, "force")).toBe("force");
    expect(resolvePagerMarkdownMode(markdown, "plain")).toBe("plain");
    expect(resolvePagerMarkdownMode(markdown, "auto")).toBe("force");
    expect(resolvePagerMarkdownMode("plain tool output", "auto")).toBe("plain");
  });

  it("renders formatted markdown separately from raw source", () => {
    const body = "# Heading\n\n**bold** text";
    const formatted = pagerLines(body, 48, 8, "formatted").map(stripAnsi).join("\n");
    const raw = pagerLines(body, 48, 8, "raw").join("\n");
    expect(formatted).toContain("Heading");
    expect(formatted).not.toContain("# Heading");
    expect(formatted).not.toContain("**bold**");
    expect(raw).toContain("# Heading");
    expect(raw).toContain("**bold** text");
  });

  it("uses the active Ink palette instead of ambient Chalk settings", () => {
    const body = "# Heading\n\n```ts\nconst value = 42;\n```";
    const colored = pagerLines(body, 72, 12, "formatted", false, colorInk).join("\n");
    const plain = pagerLines(body, 72, 12, "formatted", false, ink).join("\n");

    expect(colored).toContain("\x1b[38;2;");
    expect(plain).not.toContain("\x1b[");
  });
});

describe("pager source normalization and width", () => {
  it.each([[32, 10], [16, 5], [8, 4], [1, 1]])("retains and scrolls full raw commands at %i by %i", (columns, rows) => {
    const body = `printf '%s' '  full    command  ' ${"nested/path/".repeat(12)} FINAL`;
    const lines = pagerLines(body, columns, rows, "raw");
    expect(lines.join("")).toBe(body);
    let state: PagerPanelState = { ...PAGER_INITIAL_STATE, format: "raw" };
    const visited = new Set<number>();
    for (let i = 0; i <= lines.length; i++) {
      const frame = pagerView({ ink, columns, rows, title: "Output", lines, state });
      for (const row of panelFrameRows(frame).rows) expect(displayWidth(row)).toBeLessThanOrEqual(columns);
      const visible = frame.body.slice(rows >= 7 ? 1 : 0).map(stripAnsi);
      expect(visible).toEqual(lines.slice(state.top, state.top + visible.length));
      for (let offset = 0; offset < visible.length; offset++) visited.add(state.top + offset);
      state = pagerKey({ state, chord: "down", lines, rows, live: false, body }).state;
    }
    expect(visited.size).toBe(lines.length);
  });

  it("cleans fs.read and diff gutters only in formatted mode", () => {
    const fsRead = [
      "# fs.read path=/tmp/notes.md lines=1-3 of 3",
      "1: # Notes",
      "2: ",
      "3: **bold** text",
      "# hasMore=false",
    ].join("\n");
    const formattedFsRead = pagerLines(fsRead, 80, 8, "formatted").map(stripAnsi).join("\n");
    expect(formattedFsRead).toContain("Notes");
    expect(formattedFsRead).toContain("bold text");
    expect(formattedFsRead).not.toContain("fs.read path");
    expect(formattedFsRead).not.toContain("1: # Notes");

    const diff = ["  1 │ # Notes", "  2 │ ", "  3 │ **bold** text"].join("\n");
    const formattedDiff = pagerLines(diff, 80, 8, "formatted").map(stripAnsi).join("\n");
    const rawDiff = pagerLines(diff, 80, 8, "raw").map(stripAnsi).join("\n");
    expect(formattedDiff).toContain("Notes");
    expect(formattedDiff).not.toContain("│ # Notes");
    expect(rawDiff).toContain("│ # Notes");
  });

  it("accounts for width after wrapping", () => {
    const columns = 32;
    const rows = 4;
    const lines = pagerLines("word ".repeat(200), columns, rows, "raw");
    const textWidth = panelBodyWidth(columns) - 2;
    expect(lines.length).toBeGreaterThan(panelBodyHeight(rows));
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(textWidth);

    const frame = pagerView({
      ink,
      columns,
      rows,
      title: "t",
      lines,
      state: PAGER_INITIAL_STATE,
    });
    for (const row of panelFrameRows(frame).rows) {
      expect(displayWidth(row)).toBeLessThanOrEqual(columns);
    }
  });

  it("searches ANSI-bearing raw lines after stripping paint codes", () => {
    const body = "\x1b[31mneedle\x1b[0m other";
    const lines = pagerLines(body, 80, 8, "raw");
    let state = pagerKey({
      state: PAGER_INITIAL_STATE,
      chord: "ctrl+r",
      lines,
      rows: 8,
      live: false,
      body,
    }).state;
    for (const char of "needle") {
      state = pagerKey({
        state,
        chord: char,
        text: char,
        lines,
        rows: 8,
        live: false,
        body,
      }).state;
    }
    state = pagerKey({
      state,
      chord: "enter",
      lines,
      rows: 8,
      live: false,
      body,
    }).state;
    expect(state.query).toBe("needle");
    expect(state.caret).toBe(0);

    const frame = pagerView({
      ink: colorInk,
      columns: 80,
      rows: 8,
      title: "t",
      lines,
      state,
    });
    expect(panelFrameRows(frame).rows[2]).toContain(SEARCH_ACTIVE_OPEN);
  });
});

describe("pager keys", () => {
  it("scrolls the view by line, page, and to the ends", () => {
    expect(press(PAGER_INITIAL_STATE, "j").state.top).toBe(1);
    expect(press(PAGER_INITIAL_STATE, "down").state.top).toBe(1);
    expect(press({ ...PAGER_INITIAL_STATE, top: 3, caret: 3 }, "k").state.top).toBe(2);
    expect(press(PAGER_INITIAL_STATE, "pagedown").state.top).toBe(5);
    expect(press(PAGER_INITIAL_STATE, "shift+g").state).toMatchObject({ top: 7, caret: 11 });
    expect(press({ ...PAGER_INITIAL_STATE, top: 5, caret: 5 }, "g").state).toMatchObject({ top: 0, caret: 0 });
    expect(press(PAGER_INITIAL_STATE, "ctrl+d").state).toMatchObject({ top: 7, caret: 11 });
    expect(press({ ...PAGER_INITIAL_STATE, top: 5, caret: 5 }, "ctrl+u").state).toMatchObject({ top: 0, caret: 0 });
  });

  it("tracks the leading edge row so paging prefetch sees the travel direction", () => {
    let state = PAGER_INITIAL_STATE;
    for (let i = 0; i < 11; i += 1) state = press(state, "j").state;
    expect(state).toMatchObject({ top: 7, caret: 11 });
    state = press(state, "k").state;
    expect(state).toMatchObject({ top: 6, caret: 6 });
  });

  it("runs a find and steps matches with n and N", () => {
    let state = press(PAGER_INITIAL_STATE, "ctrl+r").state;
    expect(state.finding).toBe(true);
    state = press(state, "l", "l").state;
    state = press(state, "i", "i").state;
    state = press(state, "n", "n").state;
    state = press(state, "e", "e").state;
    expect(state.draft).toBe("line");
    state = press(state, "enter").state;
    expect(state.finding).toBe(false);
    expect(state.query).toBe("line");
    expect(state.caret).toBe(0);
    state = press(state, "n").state;
    expect(state.caret).toBe(1);
    state = press(state, "shift+n").state;
    expect(state.caret).toBe(0);
  });

  it("escapes the find prompt without changing the query", () => {
    const state = press({ ...PAGER_INITIAL_STATE, query: "line" }, "ctrl+r").state;
    const escaped = press(state, "escape").state;
    expect(escaped.finding).toBe(false);
    expect(escaped.query).toBe("line");
  });

  it("paints matches with the search highlight colours", () => {
    const colored = pagerView({
      ink: colorInk,
      columns: 80,
      rows: 8,
      title: "t",
      lines: pagerLines(BODY, 80, 8, PAGER_INITIAL_STATE.format),
      state: { ...PAGER_INITIAL_STATE, query: "line 1" },
    });
    expect(panelFrameRows(colored).rows[2]).toContain(SEARCH_MATCH_OPEN);
  });

  it("toggles format and follow", () => {
    expect(press(PAGER_INITIAL_STATE, "r").state.format).toBe("raw");
    expect(press({ ...PAGER_INITIAL_STATE, format: "raw" }, "f").state.format).toBe("formatted");
    const live = pagerKey({
      state: PAGER_INITIAL_STATE,
      chord: "l",
      lines: pagerLines(BODY, 80, 8, PAGER_INITIAL_STATE.format),
      rows: 8,
      live: true,
      body: BODY,
    });
    expect(live.state.follow).toBe(true);
  });

  it("ignores removed export shortcuts while retaining copy and close", () => {
    for (const chord of ["s", "e", "ctrl+s", "ctrl+e", "ctrl+shift+s", "ctrl+shift+e"]) {
      const result = press(PAGER_INITIAL_STATE, chord);
      expect(result.handled).toBe(false);
      expect(result.effects).toEqual([]);
      expect(result.state).toBe(PAGER_INITIAL_STATE);
    }
    expect(press(PAGER_INITIAL_STATE, "c").effects).toEqual([
      { kind: "copy", text: BODY },
    ]);
    expect(press(PAGER_INITIAL_STATE, "q").effects).toEqual([{ kind: "close" }]);
    expect(press(PAGER_INITIAL_STATE, "ctrl+w").handled).toBe(false);
  });
});

describe("pager controller wiring", () => {
  it("starts formatted for forced markdown and raw for plain mode", () => {
    const harness = createHarness();
    const body = "# Heading\n\n**bold** text";
    expect(harness.overlay.openPager("docs", body, undefined, undefined, "force")).toBe(true);
    expect(harness.panels.getSnapshot().pager.format).toBe("formatted");
    harness.overlay.close();
    expect(harness.overlay.openPager("docs", body, undefined, undefined, "plain")).toBe(true);
    expect(harness.panels.getSnapshot().pager.format).toBe("raw");
  });

  it("copies the body and closes on q", async () => {
    const harness = createHarness();
    harness.overlay.openPager("out", BODY);
    expect(harness.press("c")).toBe(true);
    await Promise.resolve();
    expect(harness.copied).toEqual([BODY]);
    expect(harness.press("q")).toBe(true);
    expect(harness.overlay.isOpen()).toBe(false);
  });

  it("keeps live pager content current while the reader is scrolled away from follow", async () => {
    let body = "first line";
    const listeners = new Set<() => void>();
    const page = async (offset: number) => ({
      body: body.slice(offset), offset, nextOffset: body.length, totalBytes: body.length,
      pageNumber: 1, pageCount: 1,
    });
    const source = {
      path: "memory://live",
      pageBytes: 1024,
      readPage: page,
      readTail: () => page(0),
      search: async () => undefined,
      readAll: async () => body,
      watch(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
      isGrowing: () => true,
      dispose() {},
    };
    const harness = createHarness();
    harness.overlay.openPager("live", body, source, undefined, "plain");
    await vi.waitFor(() => expect(harness.panels.getSnapshot().pagerBody).toBe("first line"));
    harness.press("g");
    expect(harness.panels.getSnapshot().pager.follow).toBe(false);
    body = "first line\nnew usage row";
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(harness.panels.getSnapshot().pagerBody).toBe(body));
    expect(harness.panels.getSnapshot().pager.follow).toBe(false);
  });

  it("leaves the pager and terminal untouched by removed export keys", () => {
    const harness = createHarness();
    harness.overlay.openPager("out", BODY);
    const snapshot = harness.panels.getSnapshot();
    for (const chord of ["s", "e", "ctrl+s", "ctrl+e", "ctrl+shift+s", "ctrl+shift+e"]) harness.press(chord);
    expect(harness.panels.getSnapshot().pagerBody).toBe(snapshot.pagerBody);
    expect(harness.panels.getSnapshot().pager).toEqual(snapshot.pager);
    expect(harness.copied).toEqual([]);
    expect(harness.toasts).toEqual([]);
    expect(harness.overlay.getState().kind).toBe("pager");
  });

  it("only loads a source's full body for copy, not for removed exports", async () => {
    const readAll = vi.fn(async () => BODY);
    const dispose = vi.fn();
    const source: ArtifactPagerSource = {
      path: "memory://paged",
      pageBytes: 1024,
      readPage: async () => ({ body: BODY, offset: 0, nextOffset: BODY.length, totalBytes: BODY.length, pageNumber: 1, pageCount: 1 }),
      search: async () => undefined,
      readAll,
      dispose,
    };
    const harness = createHarness();
    harness.overlay.openPager("out", BODY, source);
    await vi.waitFor(() => expect(harness.panels.getSnapshot().pagerBody).toBe(BODY));
    for (const chord of ["s", "e", "ctrl+s", "ctrl+e"]) harness.press(chord);
    await Promise.resolve();
    expect(readAll).not.toHaveBeenCalled();
    expect(harness.overlay.getState().kind).toBe("pager");
    harness.press("c");
    await vi.waitFor(() => expect(harness.copied).toEqual([BODY]));
    expect(readAll).toHaveBeenCalledOnce();
    harness.press("q");
    expect(harness.overlay.getState().kind).toBe("none");
    expect(dispose).toHaveBeenCalledOnce();
  });
});
