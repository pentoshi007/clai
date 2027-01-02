import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangeJournal, pruneJournals } from "../../src/agent/subagents/change-journal.js";
import { JournalFiles } from "../../src/agent/subagents/change-journal-files.js";
import { fileVersions } from "../../src/tools/fs/file-versions.js";
import { FileSubagentStore } from "../../src/store/subagents.js";
import { prepareImplementCall } from "../../src/agent/subagents/implement-tools.js";
import { SubagentManager, type SubagentWorkspaceOps } from "../../src/agent/subagents/manager.js";
import type { SubagentWorkerInput, SubagentWorkspace } from "../../src/agent/subagents/types.js";

const dirs: string[] = [];
const posix = process.platform !== "win32";

function temporary(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

async function setup(options: { readonly childLimit?: number } = {}) {
  const root = temporary("clai-journal-root-");
  const journal = await ChangeJournal.open(join(temporary("clai-journal-"), "child"), root, options);
  const path = (rel: string) => join(root, rel);
  const seed = (rel: string, content: string | Buffer) => {
    mkdirSync(dirname(path(rel)), { recursive: true });
    writeFileSync(path(rel), content);
  };
  const childWrite = async (rel: string, content: string | Buffer) => {
    await journal.before(path(rel));
    mkdirSync(dirname(path(rel)), { recursive: true });
    writeFileSync(path(rel), content);
    await journal.after(path(rel));
  };
  const childDelete = async (rel: string) => {
    await journal.before(path(rel));
    rmSync(path(rel), { recursive: true, force: true });
    await journal.after(path(rel));
  };
  const read = (rel: string) => readFileSync(path(rel));
  return { root, journal, path, seed, childWrite, childDelete, read };
}

const lines = (count: number, change?: { readonly at: number; readonly text: string }) =>
  Array.from({ length: count }, (_, index) => index === change?.at ? change.text : `line ${index}`).join("\n") + "\n";

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("change journal", () => {
  it("restores created, edited and deleted files with their mode, CRLF and binary bytes", async () => {
    const { journal, path, seed, childWrite, childDelete, read } = await setup();
    const binary = Buffer.from([0, 1, 2, 255, 0, 10]);
    seed("edited.txt", "one\r\ntwo\r\n");
    seed("tool.sh", "#!/bin/sh\necho hi\n");
    if (posix) chmodSync(path("tool.sh"), 0o755);
    seed("image.bin", binary);
    seed("gone.txt", "keep me\n");
    await childWrite("new/deep/created.txt", "fresh\n");
    await childWrite("edited.txt", "one\r\nTWO\r\n");
    await childWrite("tool.sh", "#!/bin/sh\necho bye\n");
    if (posix) chmodSync(path("tool.sh"), 0o644);
    await childWrite("image.bin", Buffer.from([9, 0, 9]));
    await childDelete("gone.txt");
    expect(journal.changes()).toEqual([
      { path: "edited.txt", change: "modified", additions: 1, deletions: 1 },
      { path: "gone.txt", change: "deleted", additions: 0, deletions: 1 },
      { path: "image.bin", change: "modified" },
      { path: "new/deep/created.txt", change: "added", additions: 1, deletions: 0 },
      { path: "tool.sh", change: "modified", additions: 1, deletions: 1 },
    ]);
    expect((await journal.patch(16_000)).patch).toContain("TWO");
    const result = await journal.revert("Child (revert)");
    expect(result.kept).toEqual([]);
    expect(read("edited.txt").toString()).toBe("one\r\ntwo\r\n");
    expect(read("tool.sh").toString()).toBe("#!/bin/sh\necho hi\n");
    if (posix) expect(statSync(path("tool.sh")).mode & 0o777).toBe(0o755);
    expect(read("image.bin")).toEqual(binary);
    expect(read("gone.txt").toString()).toBe("keep me\n");
    expect(existsSync(path("new"))).toBe(false);
  });

  it("merges a later non-overlapping edit by another agent and keeps a conflicting one", async () => {
    const { journal, seed, childWrite, read } = await setup();
    seed("merge.txt", lines(12));
    seed("clash.txt", lines(12));
    await childWrite("merge.txt", lines(12, { at: 1, text: "child" }));
    await childWrite("clash.txt", lines(12, { at: 1, text: "child" }));
    seed("merge.txt", lines(12, { at: 1, text: "child" }).replace("line 10", "parent"));
    seed("clash.txt", lines(12, { at: 1, text: "parent" }));
    const { kept } = await journal.revert("Child (revert)");
    expect(read("merge.txt").toString()).toBe(lines(12).replace("line 10", "parent"));
    expect(kept).toEqual(["clash.txt"]);
    expect(read("clash.txt").toString()).toBe(lines(12, { at: 1, text: "parent" }));
  });

  it("keeps and lists a file over 32 MiB", async () => {
    const { journal, seed, childWrite, read } = await setup();
    seed("large.bin", Buffer.alloc(33 * 1024 * 1024, 1));
    await childWrite("large.bin", "small now\n");
    const { kept } = await journal.revert("Child (revert)");
    expect(kept).toEqual(["large.bin"]);
    expect(read("large.bin").toString()).toBe("small now\n");
  });

  it("journals an ignored .env before a recursive delete, skips node_modules, and measures the delete budget", async () => {
    const { journal, path, seed, childDelete, read } = await setup();
    seed("tmp/.env", "SECRET=1\n");
    seed("tmp/src/a.ts", "export {};\n");
    seed("tmp/node_modules/pkg/index.js", "module.exports = 1;\n");
    await childDelete("tmp");
    expect(journal.changes().map((change) => change.path)).toEqual(["tmp/.env", "tmp/src/a.ts"]);
    await journal.revert("Child (revert)");
    expect(read("tmp/.env").toString()).toBe("SECRET=1\n");
    expect(read("tmp/src/a.ts").toString()).toBe("export {};\n");
    expect(existsSync(path("tmp/node_modules"))).toBe(false);
    const small = await setup({ childLimit: 1024 });
    small.seed("data/one.db", Buffer.alloc(700, 1));
    small.seed("data/two.db", Buffer.alloc(700, 2));
    small.seed("data/node_modules/big.bin", Buffer.alloc(4096, 3));
    await expect(small.journal.deleteBudget([small.path("data")])).resolves.toEqual({ fits: false, bytes: 1400 });
    await expect(small.journal.deleteBudget([small.path("data/one.db")])).resolves.toEqual({ fits: true, bytes: 0 });
  });

  it("counts stored bytes once and reclaims replaced edits, so repeated edits keep recording", async () => {
    const { journal, path, seed, childWrite, read } = await setup({ childLimit: 1000 });
    const original = "x".repeat(300);
    seed("a.txt", original);
    await childWrite("a.txt", "y".repeat(300));
    await childWrite("a.txt", "z".repeat(300));
    await childWrite("a.txt", original);
    await childWrite("b.txt", "n".repeat(600));
    expect(journal.takeNotice()).toBeUndefined();
    expect((await journal.patch(4096)).patch).toContain("n".repeat(600));
    const { reverted } = await journal.revert("Child (revert)");
    expect(reverted).toEqual(["b.txt"]);
    expect(read("a.txt").toString()).toBe(original);
    expect(existsSync(path("b.txt"))).toBe(false);
  });

  it("keeps a write whose blob could not be stored and lists it as unrecorded", async () => {
    const { journal, seed, childWrite, read } = await setup();
    seed("a.txt", "before\n");
    vi.spyOn(JournalFiles.prototype, "putBlob").mockRejectedValueOnce(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
    await childWrite("a.txt", "after\n");
    expect(journal.takeNotice()).toContain("Not recorded for revert: a.txt (no space left on device)");
    expect(journal.takeNotice()).toBeUndefined();
    const { kept } = await journal.revert("Child (revert)");
    expect(kept).toEqual(["a.txt"]);
    expect(read("a.txt").toString()).toBe("after\n");
  });

  it("stores a pre-revert copy of bytes a discard overwrites, and restore brings them back", async () => {
    const { journal, path, seed, read } = await setup();
    seed("notes.md", "child and editor\n");
    await journal.recordCaptured("shell", { path: path("notes.md"), before: Buffer.from("original\n"), after: Buffer.from("child and editor\n") });
    await journal.revert("Child (revert)");
    expect(read("notes.md").toString()).toBe("original\n");
    expect(journal.restorable).toBe(true);
    await expect(journal.restore("Child (restore)")).resolves.toEqual({ restored: ["notes.md"], kept: [] });
    expect(read("notes.md").toString()).toBe("child and editor\n");
    expect(journal.restorable).toBe(false);
  });

  it("finishes an interrupted discard on rerun with the same tree", async () => {
    const { journal, seed, childWrite, read } = await setup();
    for (const name of ["a", "b", "c", "d"]) {
      seed(`${name}.txt`, `${name} before\n`);
      await childWrite(`${name}.txt`, `${name} after\n`);
    }
    const stop = new AbortController();
    vi.spyOn(fileVersions, "noteWrite").mockImplementation(() => stop.abort(new Error("interrupted")));
    await expect(journal.revert("Child (revert)", stop.signal)).rejects.toThrow("interrupted");
    expect(read("a.txt").toString()).toBe("a before\n");
    expect(read("d.txt").toString()).toBe("d after\n");
    vi.mocked(fileVersions.noteWrite).mockRestore();
    await expect(journal.revert("Child (revert)")).resolves.toEqual({ reverted: ["b.txt", "c.txt", "d.txt"], kept: [] });
    for (const name of ["a", "b", "c", "d"]) expect(read(`${name}.txt`).toString()).toBe(`${name} before\n`);
  });

  it("keeps an entry without after unless the file equals its before state", async () => {
    const { journal, path, seed, read } = await setup();
    seed("crashed.txt", "before\n");
    seed("untouched.txt", "same\n");
    await journal.before(path("crashed.txt"));
    await journal.before(path("untouched.txt"));
    seed("crashed.txt", "half written\n");
    expect(journal.changes()).toEqual([]);
    await expect(journal.revert("Child (revert)")).resolves.toEqual({ reverted: [], kept: ["crashed.txt"] });
    expect(read("crashed.txt").toString()).toBe("half written\n");
  });

  it("retains recovery copies for kept files on restore and tracks POSIX mode-only changes", async () => {
    const { journal, path, seed, childWrite, read } = await setup();
    seed("a.txt", "before\n");
    await childWrite("a.txt", "after\n");
    await journal.revert("Child (revert)");
    writeFileSync(path("a.txt"), "edited-after-discard\n");
    const restore = await journal.restore("Child (restore)");
    expect(restore.kept).toEqual(["a.txt"]);
    expect(journal.restorable).toBe(true);
    if (process.platform !== "win32") {
      const modeOnly = await setup();
      modeOnly.seed("script.sh", "#!/bin/sh\necho ok\n");
      const { chmodSync, statSync } = await import("node:fs");
      chmodSync(modeOnly.path("script.sh"), 0o644);
      await modeOnly.journal.before(modeOnly.path("script.sh"));
      chmodSync(modeOnly.path("script.sh"), 0o755);
      await modeOnly.journal.after(modeOnly.path("script.sh"));
      expect(modeOnly.journal.changes()).toEqual([expect.objectContaining({ path: "script.sh", change: "modified" })]);
      await modeOnly.journal.revert("Child (revert)");
      expect(statSync(modeOnly.path("script.sh")).mode & 0o777).toBe(0o644);
    }
    expect(read("a.txt").toString()).toBe("edited-after-discard\n");
  });

  it("prunes the oldest settled run's journal first when the session is over budget", async () => {
    const root = temporary("clai-journals-");
    for (const id of ["old", "new"]) {
      const files = new JournalFiles(join(root, id));
      await files.putBlob(Buffer.alloc(1024, id.length));
      await files.saveIndex({ version: 1, files: {}, dirs: [] });
    }
    await pruneJournals(root, ["old", "new"], 1500);
    const old = await ChangeJournal.open(join(root, "old"), root);
    const recent = await ChangeJournal.open(join(root, "new"), root);
    expect(old.pruned).toBe(true);
    expect(recent.pruned).toBe(false);
    expect(await new JournalFiles(join(root, "new")).blobBytes()).toBe(1024);
  });

  it("lives in the session store and is removed with the session", () => {
    const history = temporary("clai-journal-store-");
    const store = new FileSubagentStore(history);
    const directory = store.journalDirectory("parent", "child-1")!;
    expect(store.journalDirectory("parent", "../escape")).toBeUndefined();
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "index.json"), "{}");
    store.remove("parent");
    expect(existsSync(directory)).toBe(false);
  });
});

const REPORT = `Status: complete
## Summary
Changed the owned files and verified them.
## Changes
- src/a.ts: rewritten.
## Verification
npx tsc --noEmit passed.
## Handoff
None.`;

function sharedManager(project: string, write: (input: SubagentWorkerInput) => Promise<void>) {
  const store = new FileSubagentStore(temporary("clai-journal-history-"));
  const workspace: SubagentWorkspace = { isolation: "shared", source: project, checkout: project, cwd: project };
  const workspaces: SubagentWorkspaceOps = {
    prepare: async () => workspace, integrate: async () => ({ status: "none", files: [] }),
    remove: async () => undefined, available: async () => true,
  };
  const manager = new SubagentManager("parent", { store, workspaces, identity: () => "developer", worker: async (input) => {
    await write(input);
    return REPORT;
  } });
  manager.setEnabled(true);
  return Object.assign(manager, { store });
}

async function guardedWrite(input: SubagentWorkerInput, path: string, content: string): Promise<void> {
  await input.fileGuard!.beforeWrite(path, "fs.write");
  writeFileSync(path, content);
  await input.fileGuard!.afterWrite(path);
}

describe("shared runs in the manager", () => {
  it("settles with journaled changes, discards them, and apply undoes the discard", async () => {
    const project = temporary("clai-shared-project-");
    mkdirSync(join(project, "src"));
    writeFileSync(join(project, "src/a.ts"), "before\n");
    const manager = sharedManager(project, async (input) => {
      await guardedWrite(input, join(project, "src/a.ts"), "child\n");
      await guardedWrite(input, join(project, "src/b.ts"), "new\n");
    });
    try {
      const { id } = manager.start({ title: "Rewrite", prompt: "Rewrite a", cwd: project, provider: "openai", model: "test", mode: "implement", scope: [join(project, "src")] });
      const settled = await manager.wait(id);
      expect(settled.integration).toMatchObject({ status: "direct", files: [
        { path: "src/a.ts", change: "modified", additions: 1, deletions: 1 }, { path: "src/b.ts", change: "added", additions: 1, deletions: 0 },
      ], patch: expect.stringContaining("+child") });
      await expect(manager.integrate(id, "apply")).rejects.toThrow("Shared runs are already in the tree. Use discard to revert them.");
      const discarded = await manager.integrate(id, "discard");
      expect(discarded.integration).toMatchObject({ status: "discarded" });
      expect(readFileSync(join(project, "src/a.ts"), "utf8")).toBe("before\n");
      expect(existsSync(join(project, "src/b.ts"))).toBe(false);
      await expect(manager.integrate(id, "discard")).rejects.toThrow("Its changes were already discarded");
      const restored = await manager.integrate(id, "apply");
      expect(restored.integration).toMatchObject({ status: "direct", detail: "Restored 2 files reverted by discard." });
      expect(readFileSync(join(project, "src/a.ts"), "utf8")).toBe("child\n");
      expect(readFileSync(join(project, "src/b.ts"), "utf8")).toBe("new\n");
    } finally {
      manager.dispose();
    }
  });

  it("answers discard of a pruned run with the pruned text", async () => {
    const project = temporary("clai-shared-pruned-");
    mkdirSync(join(project, "src"));
    const manager = sharedManager(project, (input) => guardedWrite(input, join(project, "src/a.ts"), "child\n"));
    try {
      const { id } = manager.start({ title: "Write", prompt: "Write a", cwd: project, provider: "openai", model: "test", mode: "implement", scope: [join(project, "src")] });
      await manager.wait(id);
      await new JournalFiles(manager.store.journalDirectory("parent", id)!).prune();
      await expect(manager.integrate(id, "discard")).rejects.toThrow("This run's change journal was pruned to save space; nothing to revert.");
    } finally {
      manager.dispose();
    }
  });

  it("answers discard of a run without a journal with the no-journal text", async () => {
    const project = temporary("clai-shared-empty-");
    const manager = sharedManager(project, async () => undefined);
    try {
      const { id } = manager.start({ title: "Idle", prompt: "Look only", cwd: project, provider: "openai", model: "test", mode: "implement", scope: [join(project, "src")] });
      await manager.wait(id);
      await expect(manager.integrate(id, "discard")).rejects.toThrow("This run has no change journal; nothing to revert.");
    } finally {
      manager.dispose();
    }
  });

  it("refuses a recursive delete that does not fit the journal budget", async () => {
    const { journal, root, seed } = await setup({ childLimit: 1024 });
    seed("cache/data.db", Buffer.alloc(3 * 1024 * 1024, 1));
    const context = { workspace: { isolation: "shared" as const, source: root, checkout: root, cwd: root }, scope: [join(root, "cache")], journal };
    await expect(prepareImplementCall(context, { name: "fs.delete", args: { path: "cache", recursive: true } }))
      .rejects.toThrow("Too large to keep a revert copy: cache holds 3 MiB outside dependency folders. Delete specific paths, or ask the parent with main.send.");
    await expect(prepareImplementCall(context, { name: "fs.delete", args: { path: "cache/data.db" } })).resolves.toMatchObject({ name: "fs.delete" });
  });
});
