import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildFileChange } from "../../../src/tools/file-diff.js";
import {
  cleanArgsLabel,
  formatToolPagerBody,
  openToolOutputPager,
  pathFromArgsDisplay,
} from "../../../src/ui-core/rendering/open-tool-output.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("formatToolPagerBody", () => {
  it("renders web.search payloads as a numbered hit list", () => {
    const raw = [
      "duckduckgo: 2 results",
      JSON.stringify({
        results: [
          {
            title: "Keir Starmer",
            url: "https://example.com/a",
            snippet: "Current PM since 2024.",
          },
          {
            title: "GOV.UK",
            url: "https://www.gov.uk/pm",
            snippet: "Official page.",
          },
        ],
      }),
    ].join("\n");
    const out = formatToolPagerBody(raw);
    expect(out).toContain("duckduckgo: 2 results");
    expect(out).toContain("1. Keir Starmer");
    expect(out).toContain("   https://example.com/a");
    expect(out).toContain("2. GOV.UK");
    expect(out).not.toContain('"results"');
  });

  it("pretty-prints generic JSON objects", () => {
    const raw = '{"ok":true,"count":1}';
    const out = formatToolPagerBody(raw);
    expect(out).toContain('"ok": true');
    expect(out).toContain('"count": 1');
  });

  it("leaves non-JSON text alone", () => {
    const raw = "duckduckgo: 5 results\nhello";
    expect(formatToolPagerBody(raw)).toBe(raw);
  });

  it("leaves invalid JSON alone", () => {
    const raw = "{not json";
    expect(formatToolPagerBody(raw)).toBe(raw);
  });
});

describe("tool pager titles", () => {
  it.each([
    ["shell.exec", "printf INPUT_FIRST\n\nprintf INPUT_AFTER_BLANK"],
    ["web.search", "who is uk pm"],
    ["web.search", "x".repeat(800)],
    ["fs.read", '{"path":"/missing/pager-fixture.ts","offset":55}'],
    ["mcp.call", '{"name":"fixture.lookup","arguments":{"query":"input"}}'],
    ["shell.exec", ""],
  ])("shows only %s in the border and keeps input in the body", async (name, argsDisplay) => {
    let opened: { title: string; body: string } | undefined;
    const services = {
      overlay: { openPager(title: string, body: string) { opened = { title, body }; return true; } },
      session: { spool: { tail: () => "OUTPUT" }, notice() {} },
    } as never;
    await openToolOutputPager(services, { toolCallId: "pager-title", name, argsDisplay, artifactPath: undefined });
    expect(opened?.title).toBe(name);
    const input = cleanArgsLabel(name, argsDisplay);
    if (input) expect(opened?.body.split(input)).toHaveLength(2);
    expect(opened?.body).toContain("OUTPUT");
  });
});

describe("cleanArgsLabel / pathFromArgsDisplay", () => {
  it("recovers path from truncated JSON history dumps", () => {
    const truncated =
      '{"path":"/Users/aniketpandey/Desktop/todo-app/src/components/TodoForm.tsx","o…';
    expect(cleanArgsLabel("fs.read", truncated)).toContain("TodoForm.tsx");
    expect(pathFromArgsDisplay(truncated)).toContain("TodoForm.tsx");
  });

  it("resolves relative source paths and rejects command text", () => {
    expect(pathFromArgsDisplay("src/index.ts")).toBe(
      join(process.cwd(), "src/index.ts"),
    );
    expect(pathFromArgsDisplay("npm test && echo done")).toBeUndefined();
  });

  it("opens fs.read cards through the source-file pager", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clai-fs-read-card-"));
    tempDirs.push(dir);
    const path = join(dir, "notes.txt");
    const content = "first line\nsecond line\n";
    await writeFile(path, content);
    let opened: { body: string } | undefined;
    const services = {
      overlay: {
        openPager(_title: string, body: string) {
          opened = { body };
          return true;
        },
      },
      session: { spool: { tail: () => "" }, notice() {} },
    } as never;

    await openToolOutputPager(services, {
      toolCallId: "fs-read-card",
      name: "fs.read",
      argsDisplay: `${path}\noffset=2 · limit=1 · lines=2`,
      artifactPath: undefined,
    } as never);

    expect(opened?.body).toContain(content);
    expect(opened?.body).toContain("full file");
  });

  it("keeps the full shell command for pager body headers (no ellipsis)", () => {
    const cmd = [
      'echo "=== localhost ===" && curl -s -o /dev/null -w "HTTP %{http_code}\\n"',
      "--max-time 5 http://localhost:5173/",
      '&& echo "=== title ===" && curl -s http://localhost:5173/ | grep -i title',
    ].join(" ");
    expect(cleanArgsLabel("shell.exec", cmd)).toBe(cmd);
    expect(cleanArgsLabel("shell.exec", cmd)).not.toContain("…");
    const short = cleanArgsLabel("shell.exec", cmd, { maxLen: 48 });
    expect(short.endsWith("…")).toBe(true);
    expect(short.length).toBeLessThanOrEqual(48);
  });
});


describe("large file-change pager", () => {
  it("opens omitted after-content through a bounded full-file source", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clai-large-diff-"));
    tempDirs.push(dir);
    const path = join(dir, "large.ts");
    const content = Array.from(
      { length: 6_000 },
      (_, index) => `export const line${index} = "${"x".repeat(24)}";`,
    ).join("\n");
    await writeFile(path, content);
    const change = buildFileChange({
      path,
      before: "",
      after: content,
      kind: "create",
    });
    expect(change.afterText).toBeUndefined();

    let opened:
      | {
          body: string;
          source: { readAll(): Promise<string>; dispose(): void } | undefined;
        }
      | undefined;
    const services = {
      overlay: {
        openPager(
          _title: string,
          body: string,
          source: { readAll(): Promise<string>; dispose(): void } | undefined,
        ) {
          opened = { body, source };
          return true;
        },
      },
      session: {
        notice() {},
        spool: { tail: () => "" },
      },
    } as never;

    await openToolOutputPager(
      services,
      {
        toolCallId: "large-diff",
        name: "fs.write",
        argsDisplay: path,
        artifactPath: undefined,
        fileChanges: [change],
      } as never,
      { fileChange: change },
    );

    expect(opened?.source).toBeDefined();
    expect(opened?.body).toContain("export const line0");
    expect(await opened!.source!.readAll()).toBe(content);
    opened?.source?.dispose();
  });
});


describe("large output pager", () => {
  it("keeps the complete body behind a bounded source", async () => {
    const body = `${"output-line\n".repeat(20_000)}LAST-LINE`;
    let opened:
      | {
          body: string;
          source: { readAll(): Promise<string>; dispose(): void } | undefined;
        }
      | undefined;
    const services = {
      overlay: {
        openPager(
          _title: string,
          pagerBody: string,
          source: { readAll(): Promise<string>; dispose(): void } | undefined,
        ) {
          opened = { body: pagerBody, source };
          return true;
        },
      },
      session: {
        notice() {},
        spool: { tail: () => "" },
      },
    } as never;

    await openToolOutputPager(
      services,
      {
        toolCallId: "large-output",
        name: "shell.exec",
        argsDisplay: "generate output",
        artifactPath: undefined,
      } as never,
      { bodyOverride: body },
    );

    expect(opened?.source).toBeDefined();
    expect(Buffer.byteLength(opened?.body ?? "", "utf8")).toBeLessThan(
      Buffer.byteLength(body, "utf8"),
    );
    expect(await opened!.source!.readAll()).toBe(body);
    opened?.source?.dispose();
  });
});

describe("tool pager regions", () => {
  const capture = () => {
    const calls: { body: string; source: { dispose(): void } | undefined; highlightPath: string | undefined; regions: Record<string, unknown> | undefined }[] = [];
    const services = {
      overlay: {
        openPager(
          _title: string,
          body: string,
          source: { dispose(): void } | undefined,
          highlightPath: string | undefined,
          _markdown: string | undefined,
          regions: Record<string, unknown> | undefined,
        ) {
          calls.push({ body, source, highlightPath, regions });
          return true;
        },
      },
      session: { notice() {}, spool: { tail: () => "file1.txt\nfile2.txt" } },
    } as never;
    return { calls, services };
  };

  it.each([[undefined, "running"], ["ok", "success"], ["failed", "failed"], ["blocked", "failed"]] as const)("marks every multiline command line with its %s status, blank lines included", async (status, inputTone) => {
    const { calls, services } = capture();
    const command = "cat > /tmp/x.sh <<'EOF'\necho one\n\necho two\nEOF";
    await openToolOutputPager(services, {
      toolCallId: "shell-heredoc",
      name: "shell.exec",
      argsDisplay: command,
      artifactPath: undefined,
      status,
    } as never);
    const opened = calls[0]!;
    expect(opened.regions).toEqual({ inputEnd: 5, inputTone });
    const lines = opened.body.split("\n");
    expect(lines.slice(0, 5).join("\n")).toBe(command);
    expect(opened.body).not.toContain(`command: ${command}`);
    expect(lines.slice(6)).toEqual(["file1.txt", "file2.txt"]);
  });

  it("bounds fs.read highlighting to the verbatim file body", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clai-fs-read-regions-"));
    tempDirs.push(dir);
    const path = join(dir, "sample.ts");
    const content = "const a = 1;\nok\n── banner ──\nartifact: kept\nexport {};";
    await writeFile(path, content);
    const { calls, services } = capture();
    await openToolOutputPager(services, {
      toolCallId: "fs-read-regions",
      name: "fs.read",
      argsDisplay: path,
      artifactPath: undefined,
    } as never);
    const opened = calls[0]!;
    expect(opened.highlightPath).toBe(path);
    const { codeStart, codeEnd } = opened.regions as { codeStart: number; codeEnd: number };
    expect(opened.body.split("\n").slice(codeStart, codeEnd).join("\n")).toBe(content);
    expect(opened.body.split("\n")[codeEnd + 1]).toBe("── full file ──");
  });

  it("pages long source files from disk and highlights every page", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clai-fs-read-paged-"));
    tempDirs.push(dir);
    const path = join(dir, "long.ts");
    await writeFile(path, Array.from({ length: 3_000 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
    const { calls, services } = capture();
    await openToolOutputPager(services, {
      toolCallId: "fs-read-paged",
      name: "fs.read",
      argsDisplay: path,
      artifactPath: undefined,
    } as never);
    const opened = calls[0]!;
    expect(opened.source).toBeDefined();
    expect(opened.highlightPath).toBe(path);
    expect(opened.regions).toEqual({ codeStart: 0, codeOnEveryPage: true });
    expect(opened.body.startsWith("export const v0 = 0;")).toBe(true);
    opened.source?.dispose();
  });

  it("keeps every page highlighted when only the header and note push a file past the inline budget", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clai-fs-read-boundary-"));
    tempDirs.push(dir);
    const path = join(dir, "boundary.ts");
    await writeFile(path, Array.from({ length: 1_999 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
    const { calls, services } = capture();
    await openToolOutputPager(services, {
      toolCallId: "fs-read-boundary",
      name: "fs.read",
      argsDisplay: path,
      artifactPath: undefined,
    } as never);
    const opened = calls[0]!;
    expect(opened.source).toBeDefined();
    expect(opened.source?.path).toBe(path);
    expect(opened.regions).toEqual({ codeStart: 0, codeOnEveryPage: true });
    expect(opened.body.startsWith("export const v0 = 0;")).toBe(true);
    opened.source?.dispose();
  });
});
