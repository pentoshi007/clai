import { describe, expect, it } from "vitest";
import { formatToolArgs } from "../../../src/agent/tool-call-parser.js";
import { presentFsReadArgs } from "../../../src/ui-core/rendering/tool-presenter.js";
import { parseBatchSections, presentBatchSection } from "../../../src/ui-core/rendering/batch-sections.js";
import { pathFromArgsDisplay, openToolOutputPager } from "../../../src/ui-core/rendering/open-tool-output.js";
import { extractFsReadFileBody } from "../../../src/ui-core/rendering/pager-source.js";
import { defaultPagerMarkdownMode } from "../../../src/ui-core/rendering/pager-view-policy.js";
import { formatSubagentRun } from "../../../src/ui-core/rendering/subagent-source.js";
import { formatFsReadSection } from "../../../src/tools/fs/read-sections.js";
import { blockContextFor } from "../../../src/classic/feed/feed-blocks.js";
import { buildToolLines, toolHeaderLines } from "../../../src/classic/blocks/tool-lines.js";
import { buildBatchLines } from "../../../src/classic/blocks/batch-lines.js";
import { displayWidth, stripAnsi } from "../../../src/classic/render/measure.js";
import { middleClipText } from "../../../src/ui-core/rendering/text-width.js";
import { transcriptItems, type ToolItem } from "../../../src/ui-core/state/transcript-types.js";
import { feedView, scriptedTurn } from "../../classic/feed/fixture.js";
import type { SubagentRun } from "../../../src/agent/subagents/types.js";

const files = Array.from({ length: 6 }, (_, index) => ({ path: `src/file-${index + 1}.ts`, offset: index + 1, limit: 8 }));
const args = { files };
const argsDisplay = formatToolArgs({ name: "fs.read", args });
const output = files.map((file, index) => formatFsReadSection({
  index: index + 1, total: 6, path: file.path, ok: index !== 2,
  body: index === 2 ? "ENOENT: missing file" : `# fs.read path=/repo/${file.path} lines=${file.offset}-${file.offset + 7} of 100 bytes=800\n1: PRIVATE_FILE_BODY\n# hasMore=true next={"offset":9,"limit":8}`,
})).join("\n\n");

describe("multi-file read presentation", () => {
  it("keeps every path and its filters together in one shared presentation", () => {
    const presented = presentFsReadArgs(argsDisplay);
    expect(presented.path).toBe("6 files");
    expect(presented.files?.map((file) => file.path)).toEqual(files.map((file) => file.path));
    expect(presented.files?.[3]?.options).toBe("offset=4 · limit=8");
    expect(pathFromArgsDisplay(argsDisplay)).toBeUndefined();
    expect(presentFsReadArgs(JSON.stringify({ files: [files[0]] })).files).toHaveLength(1);
  });

  it("presents the normalized filters used by redundant read inputs", () => {
    const mixed = { path: "a.ts", offset: "2", limit: "3", files: [{ path: "a.ts" }] };
    const presented = presentFsReadArgs(formatToolArgs({ name: "fs.read", args: mixed }));
    expect(presented.path).toBe("1 file");
    expect(presented.files).toEqual([{ path: "a.ts", options: "offset=2 · limit=3" }]);
    expect(formatToolArgs({ name: "fs.read", args: { path: "a.ts", files: [], offset: 2, limit: 3 } }))
      .toBe("a.ts  lines 2–4");
    const conflicting = { path: "other.ts", files: [{ path: "a.ts" }] };
    expect(formatToolArgs({ name: "fs.read", args: conflicting })).toBe(JSON.stringify(conflicting));
  });

  it.each([40, 80, 120])("shows option-free compact paths and restores complete inputs and output at %i columns", (columns) => {
    const turn = scriptedTurn();
    const source = transcriptItems(turn.state).find((item): item is ToolItem => item.kind === "tool")!;
    const item = { ...source, name: "fs.read", argsDisplay, status: "failed" as const };
    turn.spool.replace(item.toolCallId, output);
    const ctx = blockContextFor(turn.state, feedView(turn, { columns }));
    const header = toolHeaderLines(ctx, item);
    const preview = header.map(stripAnsi);
    expect(preview).toHaveLength(7);
    const collapsed = preview.join("\n");
    expect(collapsed).toContain("Explored");
    expect(collapsed).not.toMatch(/…|offset=|limit=|PRIVATE_FILE_BODY/);
    expect(header.join("\n")).toContain(ctx.ink.fg("diffDel", files[2]!.path));
    const expandedCtx = blockContextFor({ ...turn.state, expandOutputGlobal: true }, feedView(turn, { columns }));
    const expandedHeader = toolHeaderLines(expandedCtx, item).map(stripAnsi);
    expect(expandedHeader.slice(0, preview.length)).toEqual(preview);
    expect(expandedHeader.slice(preview.length + 1).map(row => row.slice(4)).join("")).toBe(argsDisplay);
    const lines = buildToolLines(expandedCtx, item).map(stripAnsi);
    const text = lines.join("\n");
    for (let index = 0; index < files.length; index += 1) {
      const path = `Read ${files[index]!.path}`;
      expect(collapsed).toContain(path);
      expect(text).toContain(path);
    }
    expect(text).toContain("PRIVATE_FILE_BODY");
    expect(text).toContain("ENOENT");
    expect(text).toContain("# end fs.read file=6/6");
    expect([...preview, ...lines].every((line) => displayWidth(line) <= ctx.width)).toBe(true);
    expect(item.argsDisplay).toBe(argsDisplay);
    expect(turn.spool.tail(item.toolCallId)).toBe(output);
  });

  it.each([40, 80, 120])("keeps all nested paths visible in compact historical tool.batch cards at %i columns", (columns) => {
    const turn = scriptedTurn();
    const source = transcriptItems(turn.state).find((item): item is ToolItem => item.kind === "tool")!;
    const item = { ...source, name: "tool.batch", argsDisplay: "1 call: fs.read" };
    const batch = `── #1 fs.read [fail exit=1]\n${output}`;
    turn.spool.replace(item.toolCallId, batch);
    const sections = parseBatchSections(batch);
    expect(sections).toHaveLength(1);
    const presented = presentBatchSection(sections[0]!, false);
    for (const file of files) expect(presented.lines.join("\n")).toContain(file.path);
    expect(presented.lines.join("\n")).toContain("ENOENT");
    expect(presented.lines.join("\n")).not.toContain("PRIVATE_FILE_BODY");
    const ctx = blockContextFor(turn.state, feedView(turn, { columns }));
    const rows = buildBatchLines(ctx, item);
    const lines = rows.map(stripAnsi);
    const compact = lines.join("\n");
    for (const file of files) expect(compact).toContain(`Read ${file.path}`);
    expect(compact).toContain("ENOENT");
    expect(compact).not.toMatch(/PRIVATE_FILE_BODY|offset=|limit=|hasMore|status=|# fs.read/);
    expect(rows.join("\n")).toContain(ctx.ink.fg("diffDel", files[2]!.path));
    expect(rows.join("\n")).toContain(ctx.ink.fg("foreground", files[0]!.path));
    expect(rows.join("\n")).not.toContain(ctx.ink.fg("inputBorder", files[0]!.path));
    const expandedCtx = blockContextFor({ ...turn.state, expandOutputGlobal: true }, feedView(turn, { columns }));
    const expanded = buildBatchLines(expandedCtx, item).map(stripAnsi);
    expect(expanded.join("\n")).toContain("PRIVATE_FILE_BODY");
    expect(expanded.join("\n")).toContain("# end fs.read file=6/6");
    expect([...lines, ...expanded].every((line) => displayWidth(line) <= ctx.width)).toBe(true);
  });

  it.each([40, 80, 120])("keeps historical single-file batch read paths option-free at %i columns", (columns) => {
    const turn = scriptedTurn();
    const source = transcriptItems(turn.state).find((item): item is ToolItem => item.kind === "tool")!;
    const item = { ...source, name: "tool.batch", argsDisplay: "1 call: fs.read" };
    const ctx = blockContextFor(turn.state, feedView(turn, { columns }));
    for (const metadata of ["lines=1-8 of 100 bytes=800", 'pattern="value" matches=1', "bytes=800 truncated=true"]) {
      turn.spool.replace(item.toolCallId, `── #1 fs.read [ok]\n# fs.read path=/repo/src/app.ts ${metadata}\n1: PRIVATE_FILE_BODY`);
      const lines = buildBatchLines(ctx, item).map(stripAnsi);
      const text = lines.join("\n");
      expect(text).toContain("Read /repo/src/app.ts");
      expect(text).not.toMatch(/lines=|bytes=|pattern=|PRIVATE_FILE_BODY|# fs.read/);
      expect(lines.every(line => displayWidth(line) <= ctx.width)).toBe(true);
    }
  });

  it("opens the combined output with boundaries and original line numbers preserved", async () => {
    let opened: { title: string; body: string; path: unknown; mode: unknown } | undefined;
    const services = {
      overlay: { openPager(title: string, body: string, _source: unknown, path: unknown, mode: unknown) { opened = { title, body, path, mode }; return true; } },
      session: { spool: { tail: () => output }, notice() {} },
    } as never;
    await openToolOutputPager(services, { toolCallId: "multi", name: "fs.read", argsDisplay, artifactPath: undefined } as never);
    expect(opened?.title).toBe("fs.read");
    expect(opened?.body).toContain("path: 6 files");
    expect(opened?.body).toContain(output);
    expect(opened?.path).toBeUndefined();
    expect(opened?.mode).toBe("plain");
    expect(extractFsReadFileBody(output)).toBe(output);
    expect(defaultPagerMarkdownMode({ kind: "tool", toolName: "fs.read", body: output.replace("PRIVATE_FILE_BODY", "# Markdown heading") })).toBe("plain");
  });

  it("shows option-free child read usage and failures without file contents or diagnostics", () => {
    const run: SubagentRun = {
      id: "child", parentSessionId: "parent", title: "Read evidence", prompt: "Read relevant files", cwd: "/repo",
      provider: "openai", model: "test", status: "running", attempt: 1, createdAt: 1, updatedAt: 1,
      events: [
        { sequence: 0, timestamp: 1, kind: "tool", text: `Calling fs.read: ${JSON.stringify(args)}` },
        { sequence: 1, timestamp: 2, kind: "tool", text: `Error:\n${output}` },
      ],
    };
    const text = formatSubagentRun(run);
    expect(text).toContain("✗ Explored");
    for (let index = 0; index < files.length; index += 1) expect(text).toContain(`Read ${index === 2 ? "✗ " : ""}${files[index]!.path}`);
    expect(text).not.toMatch(/PRIVATE_FILE_BODY|hasMore|"files"|options:|offset=|limit=|ENOENT/);
  });

  it("clips long paths in the middle without losing their filename or exceeding terminal width", () => {
    const clipped = middleClipText(`/root/${"λ界-directory/".repeat(20)}important.ts`, 40);
    expect(clipped).toContain("…");
    expect(clipped).toContain("important.ts");
    expect(displayWidth(clipped)).toBeLessThanOrEqual(40);
  });
});
