import { describe, expect, it } from "vitest";
import { buildPagerRows, pagerRowSearch, pagerRowWindow, readMetadataPathRange } from "../../src/tui-v2/components/pager/pager-rows.js";
import { renderColumns } from "../../src/ui-core/rendering/text-width.js";
import { preparePagerDisplay } from "../../src/tui-v2/rendering/pager-markdown.js";
import { pagerRegionsForPage } from "../../src/ui-core/rendering/pager-regions.js";

describe("continuous pager rows", () => {
  it("keeps every wrapped raw subagent character within the column budget", () => {
    const line = `✓ Shell inspect ${"docs/日本語-🔬/".repeat(60)}report.md --full`;
    const lines = [line];
    const rows = buildPagerRows({
      display: { mode: "plain", lines: lines.map((plain) => ({ plain })) },
      lines, contentCols: 40, useDiffGutters: false, isSubagent: true, highlightPath: "", wrapRows: true,
    });
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.map((row) => row.line).join("")).toBe(line);
    for (const row of rows) {
      expect(row.kind).toBe("subagent");
      expect(renderColumns(row.line)).toBeLessThanOrEqual(40);
    }
  });

  const plainRows = (
    body: string,
    options: Pick<Parameters<typeof buildPagerRows>[0], "regions" | "readPage"> & { highlightPath?: string; contentCols?: number } = {},
  ) => {
    const display = preparePagerDisplay({ body, width: 80, mode: "plain", defaultFg: "#ffffff", theme: {} as never, colorMode: "truecolor" } as never);
    const lines = display.lines.map((line) => line.plain);
    return buildPagerRows({
      display, lines, contentCols: options.contentCols ?? 80,
      useDiffGutters: Boolean(options.highlightPath), isSubagent: false,
      highlightPath: options.highlightPath ?? "", regions: options.regions, readPage: options.readPage,
    });
  };

  it("keeps wrapped fs.read metadata separate from excerpt text", () => {
    const lines = [
      "path: 3 files",
      '# fs.read file=1/3 path="src/example.ts" status=ok',
      '# fs.read path=/repo/src/example.ts pattern="probe" matches=10+ context=2 bytes=8058',
      '1: pattern="source content"',
      "ENOENT: missing file",
    ];
    const rows = plainRows(lines.join("\n"), { readPage: "first", contentCols: 22 });
    const metadata = rows.filter(row => row.kind === "read-metadata");
    expect(metadata).toEqual(rows.filter(row => row.index <= 2));
    const wrapped = metadata.filter(row => row.index === 2);
    expect(wrapped.length).toBeGreaterThan(1);
    expect(wrapped.map(row => row.line).join("")).toBe(lines[2]);
    expect(plainRows(lines.join("\n")).every(row => row.kind === "plain")).toBe(true);
  });

  it.each([
    ['file: /repo/source file.ts', '/repo/source file.ts'],
    ['path: ./missing.ts', './missing.ts'],
    ['# fs.read file=2/3 path="C:\\\\My Repo\\\\sample.ts" status=failed', '"C:\\\\My Repo\\\\sample.ts"'],
    ['# fs.read path=/repo/bytes=800 buffer.ts bytes=1800 truncated=true', '/repo/bytes=800 buffer.ts'],
    ['# fs.read path=/repo/sample.ts lines=2-9 of 100+ bytes=80', '/repo/sample.ts'],
    ['# fs.read path=/repo/sample.ts pattern="source\\\"value" matches=1 context=2 bytes=80', '/repo/sample.ts'],
  ])("isolates the literal path in %s", (line, path) => {
    const range = readMetadataPathRange(line);
    expect(range).toBeDefined();
    expect(line.slice(range?.start, range?.end)).toBe(path);
  });

  it("does not mistake a multi-read count for a path", () => {
    expect(readMetadataPathRange("path: 3 files")).toBeUndefined();
    expect(readMetadataPathRange("1: path: source text")).toBeUndefined();
  });

  it("does not style source text or a later page's first path line as a pager heading", () => {
    const text = "path: content\n# fs.read path=/src/example.ts";
    const excerpt = plainRows(text, { readPage: "continued" });
    expect(excerpt.map(row => row.kind)).toEqual(["plain", "read-metadata"]);
    const file = plainRows(`file: /r/sample.ts\n\n${text}`, {
      readPage: "first", highlightPath: "/r/sample.ts", regions: { codeStart: 2 },
    });
    expect(file.map(row => row.kind)).toEqual(["read-metadata", "plain", "plain", "plain"]);
    const pagedFile = plainRows(text, { readPage: "continued", highlightPath: "/r/sample.ts", regions: { codeStart: 0 } });
    expect(pagedFile.every(row => row.kind === "plain" && row.spans !== undefined)).toBe(true);
  });

  it("tones every shell.exec command line, including blank heredoc lines, and leaves output untoned", () => {
    const body = "command: cat > /tmp/x.sh <<'EOF'\necho one\n\necho two\nEOF\n\nfile1.txt\nfile2.txt";
    const rows = plainRows(body, { regions: { inputEnd: 5 } });
    const toneByIndex = new Map(rows.map((row) => [row.index, row.tone]));
    for (const index of [0, 1, 2, 3, 4]) expect(toneByIndex.get(index)).toBe("running");
    for (const index of [5, 6, 7]) expect(toneByIndex.get(index)).toBeUndefined();
    expect(rows.every((row) => row.spans === undefined)).toBe(true);
  });

  it("leaves pagers without regions untoned and unhighlighted", () => {
    for (const body of ["command: not-a-header\nexit 127\n\nreal output", "✓ anthropic  configured (env)\nStatus  2/3 ready"]) {
      const rows = plainRows(body);
      expect(rows.every((row) => row.tone === undefined && row.spans === undefined)).toBe(true);
    }
  });

  it("syntax-highlights the fs.read code region only, even when the file has box-drawing lines", () => {
    const body = "file: /tmp/sample.ts\n\nconst answer = 42;\n──── section ────\nfunction greet() {}\n\n── full file ──\n/tmp/sample.ts";
    const rows = plainRows(body, { highlightPath: "/tmp/sample.ts", regions: { codeStart: 2, codeEnd: 5 } });
    const byIndex = (index: number) => rows.find((row) => row.index === index)!;
    expect(byIndex(2).spans?.some((span) => span.kind === "keyword")).toBe(true);
    expect(byIndex(2).spans?.some((span) => span.kind === "number")).toBe(true);
    expect(byIndex(3).spans).toBeDefined();
    expect(byIndex(4).spans?.some((span) => span.kind === "keyword")).toBe(true);
    for (const index of [0, 1, 5, 6, 7]) expect(byIndex(index).spans).toBeUndefined();
    expect(rows.every((row) => row.tone === undefined)).toBe(true);
  });

  it("highlights a wrapped code line once so tokens survive the wrap boundary", () => {
    const code = 'const message = "hello world this is long"; function abc() { return 1 }';
    const rows = plainRows(`file: /r/a.ts\n\n${code}`, { highlightPath: "/r/a.ts", regions: { codeStart: 2, codeEnd: 3 }, contentCols: 30 });
    const codeRows = rows.filter((row) => row.index === 2);
    expect(codeRows.length).toBeGreaterThan(1);
    const spans = codeRows.flatMap((row) => row.spans ?? []);
    expect(spans.map((span) => span.text).join("")).toBe(code);
    for (const row of codeRows) expect((row.spans ?? []).map((span) => span.text).join("")).toBe(row.line);
    expect(spans.filter((span) => span.kind === "string").map((span) => span.text).join("")).toBe('"hello world this is long"');
    expect(spans.some((span) => span.kind === "keyword" && span.text === "this")).toBe(false);
  });

  it("highlights every page of a file-backed source past the first", () => {
    const rows = plainRows("path: /srv/app\nport: 8080", { highlightPath: "/r/config.yaml", regions: { codeStart: 0 } });
    expect(rows.every((row) => row.spans !== undefined)).toBe(true);
  });

  it("bounds mounting at every scroll position and clamps a shrinking transcript", () => {
    for (const top of [0, 500, 100_000]) {
      const window = pagerRowWindow(100_000, top, 30);
      expect(window.end - window.start).toBeLessThanOrEqual(90);
      expect(window.start).toBeGreaterThanOrEqual(0);
      expect(window.end).toBeLessThanOrEqual(100_000);
    }
    expect(pagerRowWindow(12, 100_000, 30)).toEqual({ start: 0, end: 12 });
    expect(pagerRowWindow(0, 0, 30)).toEqual({ start: 0, end: 0 });
  });

  it("highlights both halves of a match crossing a wrapped row", () => {
    const matches = [{ line: 9, column: 37, length: 8 }, { line: 9, column: 70, length: 4 }];
    const search = { matches, active: 0 };
    expect(pagerRowSearch(search, 0, 40)).toEqual({
      matches: [{ line: 9, column: 37, length: 3 }], active: 0,
    });
    expect(pagerRowSearch(search, 40, 40)).toEqual({
      matches: [{ line: 9, column: 0, length: 5 }, { line: 9, column: 30, length: 4 }], active: 0,
    });
    expect(pagerRowSearch(search, 80, 40)).toEqual({ matches: [], active: -1 });
  });
});

describe("pager regions per page", () => {
  it("applies first-page regions only on the first page unless the source is the raw file", () => {
    const shell = { inputEnd: 3 };
    expect(pagerRegionsForPage(shell, undefined)).toBe(shell);
    expect(pagerRegionsForPage(shell, 0)).toBe(shell);
    expect(pagerRegionsForPage(shell, 65_536)).toBeUndefined();
    expect(pagerRegionsForPage({ codeStart: 0, codeOnEveryPage: true }, 65_536)).toEqual({ codeStart: 0 });
    expect(pagerRegionsForPage(undefined, 0)).toBeUndefined();
  });
});
