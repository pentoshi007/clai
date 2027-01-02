import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runToolCall } from "../../src/tools/registry.js";
import { fileKey } from "../../src/tools/fs.js";
import { FileGuard, FileVersions } from "../../src/tools/fs/file-versions.js";

const CHILD = 'subagent "Fix parser" (child-1)';

function stale(path: string, writer = "another process"): string {
  return `Stale write refused: ${path} changed after you last read it (by ${writer}). Read it again, then reapply your change.`;
}

describe("file versions and guarded fs tools", () => {
  let dir: string;
  let file: string;
  let versions: FileVersions;
  let main: FileGuard;
  let child: FileGuard;

  const run = (guard: FileGuard | undefined, name: string, args: Record<string, unknown>) =>
    runToolCall({ name, args }, guard ? { fileGuard: guard } : {});

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "clai-file-versions-")));
    file = join(dir, "notes.txt");
    await writeFile(file, "one\ntwo\n");
    versions = new FileVersions();
    main = new FileGuard("the main agent", versions);
    child = new FileGuard(CHILD, versions);
    versions.begin();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses fs.replaceLines, fs.write and fs.delete after an external change", async () => {
    await run(main, "fs.read", { path: file });
    await writeFile(file, "one\ntwo\nthree\n");
    for (const [name, args] of [
      ["fs.replaceLines", { path: file, startLine: 1, endLine: 1, content: "uno" }],
      ["fs.write", { path: file, content: "replaced\n" }],
      ["fs.delete", { path: file }],
    ] as const) {
      await expect(run(main, name, args)).resolves.toMatchObject({ ok: false, output: stale(file) });
    }
    expect(await readFile(file, "utf8")).toBe("one\ntwo\nthree\n");
  });

  it("names the agent that changed the file and passes after a re-read", async () => {
    await run(main, "fs.read", { path: file });
    await expect(run(child, "fs.write", { path: file, content: "child\n" })).resolves.toMatchObject({ ok: true });
    await expect(run(main, "fs.write", { path: file, content: "main\n" })).resolves.toMatchObject({ ok: false, output: stale(file, CHILD) });
    await run(main, "fs.read", { path: file, offset: 1, limit: 1 });
    await expect(run(main, "fs.replaceLines", { path: file, startLine: 1, endLine: 1, content: "main" })).resolves.toMatchObject({ ok: true });
    await expect(run(main, "fs.write", { path: file, content: "main again\n" })).resolves.toMatchObject({ ok: true });
    await expect(run(main, "fs.delete", { path: file })).resolves.toMatchObject({ ok: true });
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a whole-file write without a read only when another agent wrote the file", async () => {
    const untouched = join(dir, "untouched.txt");
    await writeFile(untouched, "old\n");
    await expect(run(main, "fs.write", { path: untouched, content: "new\n" })).resolves.toMatchObject({ ok: true });
    await run(child, "fs.write", { path: file, content: "child\n" });
    await expect(run(main, "fs.write", { path: file, content: "main\n" })).resolves.toMatchObject({
      ok: false, output: `Read ${file} before overwriting it: ${CHILD} changed it in this session.`,
    });
    await expect(run(child, "fs.write", { path: file, content: "child again\n" })).resolves.toMatchObject({ ok: true });
  });

  it("does not refuse after the agent's own write or append when the file is only touched", async () => {
    await run(main, "fs.write", { path: file, content: "mine\n" });
    const later = new Date(Date.now() + 60_000);
    await utimes(file, later, later);
    await expect(run(main, "fs.replaceLines", { path: file, startLine: 1, endLine: 1, content: "still mine" })).resolves.toMatchObject({ ok: true });
    await expect(run(main, "fs.append", { path: file, content: "tail\n" })).resolves.toMatchObject({ ok: true });
    await expect(run(main, "fs.write", { path: file, content: "final\n" })).resolves.toMatchObject({ ok: true });
    expect(await readFile(file, "utf8")).toBe("final\n");
  });

  it("adds the change hint to an fs.edit miss and still edits current text", async () => {
    await run(main, "fs.read", { path: file });
    await run(child, "fs.write", { path: file, content: "alpha\nbeta\n" });
    const miss = await run(main, "fs.edit", { path: file, oldText: "two", newText: "2" });
    expect(miss.ok).toBe(false);
    expect(miss.output).toContain("No matches found");
    expect(miss.output).toMatch(new RegExp(`It changed after your last read \\(by ${CHILD.replace(/[()]/g, "\\$&")}\\)\\.$`));
    await expect(run(main, "fs.edit", { path: file, oldText: "beta", newText: "gamma" })).resolves.toMatchObject({ ok: true });
    expect(await readFile(file, "utf8")).toBe("alpha\ngamma\n");
  });

  it("records no stamp for a read during which the file changed", async () => {
    const before = await stat(file, { bigint: true });
    await writeFile(file, "changed during the read\n");
    main.recordRead(file, before, await stat(file, { bigint: true }));
    versions.noteWrite(fileKey(file), CHILD);
    await expect(run(main, "fs.write", { path: file, content: "main\n" })).resolves.toMatchObject({
      ok: false, output: `Read ${file} before overwriting it: ${CHILD} changed it in this session.`,
    });
  });

  it("applies the guard to stamps taken before a writer that has since ended", async () => {
    const quiet = new FileVersions();
    const guard = new FileGuard("the main agent", quiet);
    await run(guard, "fs.read", { path: file });
    await writeFile(file, "external\n");
    await expect(run(guard, "fs.replaceLines", { path: file, startLine: 1, endLine: 1, content: "x" })).resolves.toMatchObject({ ok: true });
    await run(guard, "fs.read", { path: file });
    quiet.begin();
    quiet.end();
    await writeFile(file, "external again\n");
    await expect(run(guard, "fs.write", { path: file, content: "y\n" })).resolves.toMatchObject({ ok: false, output: stale(file) });
    await run(guard, "fs.read", { path: file });
    await writeFile(file, "after the writer ended\n");
    await expect(run(guard, "fs.write", { path: file, content: "z\n" })).resolves.toMatchObject({ ok: true });
  });

  it("records stamps for every file of a multi-file read", async () => {
    const second = join(dir, "second.txt");
    await writeFile(second, "second\n");
    await run(main, "fs.read", { files: [{ path: file }, { path: second, pattern: "sec" }] });
    await writeFile(second, "second changed\n");
    await expect(run(main, "fs.write", { path: second, content: "main\n" })).resolves.toMatchObject({ ok: false, output: stale(second) });
    await expect(run(main, "fs.write", { path: file, content: "main\n" })).resolves.toMatchObject({ ok: true });
  });

  it("writes none of the files of an fs.writeMany with one stale file", async () => {
    const other = join(dir, "other.txt");
    await writeFile(other, "other\n");
    await run(main, "fs.read", { files: [{ path: file }, { path: other }] });
    await writeFile(other, "other changed\n");
    const result = await run(main, "fs.writeMany", { files: [{ path: file, content: "a\n" }, { path: other, content: "b\n" }] });
    expect(result.ok).toBe(false);
    expect(result.output).toContain(stale(other));
    expect(result.output).not.toContain(stale(file));
    expect(await readFile(file, "utf8")).toBe("one\ntwo\n");
    expect(await readFile(other, "utf8")).toBe("other changed\n");
  });

  it("refuses once to recreate a read file that another agent deleted", async () => {
    await run(main, "fs.read", { path: file });
    await expect(run(child, "fs.delete", { path: file })).resolves.toMatchObject({ ok: true });
    await expect(run(main, "fs.write", { path: file, content: "stale\n" })).resolves.toMatchObject({
      ok: false, output: `Stale write refused: ${file} was deleted after you last read it (by ${CHILD}). Write it again only if it should still exist.`,
    });
    expect(existsSync(file)).toBe(false);
    await expect(run(main, "fs.write", { path: file, content: "recreated\n" })).resolves.toMatchObject({ ok: true });
  });

  it("checks descendants before recursive delete, records removed files, and runs afterWrite on thrown mutations", async () => {
    const folder = join(dir, "tree");
    const nested = join(folder, "a.txt");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(folder, { recursive: true });
    await writeFile(nested, "one\n");
    await run(main, "fs.read", { path: nested });
    await writeFile(nested, "changed\n");
    await expect(run(main, "fs.delete", { path: folder, recursive: true })).resolves.toMatchObject({ ok: false, output: expect.stringContaining(nested) });
    expect(existsSync(nested)).toBe(true);
    await expect(run(child, "fs.delete", { path: folder, recursive: true })).resolves.toMatchObject({ ok: true });
    await expect(run(main, "fs.write", { path: nested, content: "stale\n" })).resolves.toMatchObject({
      ok: false, output: expect.stringContaining("was deleted after you last read it"),
    });
    const { guardedMutation } = await import("../../src/tools/fs/file-versions.js");
    await expect(guardedMutation(child, file, "fs.write", async () => {
      await writeFile(file, "partial\n");
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(versions.writerOf(fileKey(file))).toBe(CHILD);
  });

  it("keeps the read stamp when an append was already applied", async () => {
    await run(main, "fs.read", { path: file });
    await run(child, "fs.append", { path: file, content: "three\n" });
    const { size } = await stat(file);
    await expect(run(main, "fs.append", { path: file, content: "three\n", expectedPriorBytes: size - 6 })).resolves.toMatchObject({ ok: true });
    await expect(run(main, "fs.write", { path: file, content: "main\n" })).resolves.toMatchObject({ ok: false, output: stale(file, CHILD) });
    expect(await readFile(file, "utf8")).toBe("one\ntwo\nthree\n");
  });

  it("writes none of the files of an fs.writeMany with an invalid entry or a directory target", async () => {
    const result = await run(main, "fs.writeMany", { files: [{ path: file, content: "a\n" }, { path: dir, content: "b\n" }] });
    expect(result.ok).toBe(false);
    expect(result.output).toContain(`${dir}: is a directory`);
    expect(await readFile(file, "utf8")).toBe("one\ntwo\n");
    const invalid = await run(main, "fs.writeMany", { files: [{ path: file, content: "a\n" }, { path: 7 }] });
    expect(invalid.ok).toBe(false);
    expect(await readFile(file, "utf8")).toBe("one\ntwo\n");
  });

  it("keeps the last entry of a duplicate fs.writeMany path", async () => {
    const result = await run(main, "fs.writeMany", { files: [{ path: file, content: "first\n" }, { path: file, content: "last\n" }] });
    expect(result).toMatchObject({ ok: true });
    expect(result.output).toContain("Wrote 1 file(s)");
    expect(await readFile(file, "utf8")).toBe("last\n");
  });

  it("finishes two fs.writeMany calls that take overlapping files in opposite orders", async () => {
    const other = join(dir, "other.txt");
    const results = await Promise.all([
      run(main, "fs.writeMany", { files: [{ path: file, content: "first a\n" }, { path: other, content: "first b\n" }] }),
      run(main, "fs.writeMany", { files: [{ path: other, content: "second b\n" }, { path: file, content: "second a\n" }] }),
    ]);
    expect(results.map((result) => result.output.split("\n")[0])).toEqual(["Wrote 2 file(s):", "Wrote 2 file(s):"]);
    expect([await readFile(file, "utf8"), await readFile(other, "utf8")]).toEqual(["second a\n", "second b\n"]);
  });

  it("behaves as today without a guard", async () => {
    await run(undefined, "fs.read", { path: file });
    await writeFile(file, "external\nchange\n");
    await expect(run(undefined, "fs.replaceLines", { path: file, startLine: 1, endLine: 1, content: "x" })).resolves.toMatchObject({ ok: true });
    await expect(run(undefined, "fs.write", { path: file, content: "y\n" })).resolves.toMatchObject({ ok: true });
    const many = await run(undefined, "fs.writeMany", { files: [{ path: file, content: "first\n" }, { path: file, content: "last\n" }] });
    expect(many.output).toContain("Wrote 2 file(s)");
    expect(await readFile(file, "utf8")).toBe("last\n");
    await expect(run(undefined, "fs.delete", { path: file })).resolves.toMatchObject({ ok: true });
  });
});
