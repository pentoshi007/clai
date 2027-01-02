import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getActiveProjectRoot } from "../../src/agent/project-root.js";
import { boundedOutput, executeReadOnlyCall, formatWorkerOutput, prepareReadOnlyCall, READ_ONLY_TOOLS } from "../../src/agent/subagents/read-only-tools.js";
import { outOfScopeToolMessage } from "../../src/agent/scope-context.js";
import { EngagementPolicyEngine } from "../../src/safety/engagement-policy.js";
import { releaseSessionScope, saveSessionScope } from "../../src/store/scope.js";
import { runToolCall } from "../../src/tools/registry.js";
import type { ToolCall } from "../../src/types.js";
import { findExecutableSync } from "../../src/os/command.js";

describe("engagement scope for research children", () => {
  const sessions: string[] = [];
  const engagement = (sessionId: string) => ({ sessionId, engine: new EngagementPolicyEngine(), signal: new AbortController().signal });

  afterEach(async () => {
    for (const sessionId of sessions.splice(0)) await releaseSessionScope(sessionId).catch(() => undefined);
  });

  it("refuses web.fetch to an excluded host with the main agent's text and changes nothing without a scope", async () => {
    const scoped = `research-scope-${process.pid}-${Date.now()}`;
    const unscoped = `${scoped}-none`;
    sessions.push(scoped, unscoped);
    await saveSessionScope(scoped, { authorizedTargets: ["api.example.test"], excludedTargets: ["excluded.example.test"] });
    await saveSessionScope(unscoped, { authorizedTargets: [] });
    const execute = vi.fn(async () => ({ ok: true, output: "fetched" }));
    const excluded: ToolCall = { name: "web.fetch", args: { url: "https://excluded.example.test/" } };
    const refusal = outOfScopeToolMessage({ target: "excluded.example.test", reason: "target is explicitly excluded: excluded.example.test", allowed: ["api.example.test"] });
    await expect(executeReadOnlyCall("/repo", excluded, execute, {}, engagement(scoped))).rejects.toThrow(refusal);
    expect(execute).not.toHaveBeenCalled();
    await expect(executeReadOnlyCall("/repo", { name: "web.fetch", args: { url: "https://docs.example.org/" } }, execute, {}, engagement(scoped))).resolves.toMatchObject({ ok: true });
    await expect(executeReadOnlyCall("/repo", excluded, execute, {}, engagement(unscoped))).resolves.toMatchObject({ ok: true, output: "fetched" });
  });
});

describe("child tools for context gathering", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "child-read-tools-"));
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/example.ts"), "export const answer = 42;\n");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("delivers a complete selected skill or a clear failure when the worker context cannot fit it", async () => {
    const call = { name: "skill.load", args: { name: "document-layout" } };
    const output = "Instruction\n".repeat(1500) + "Final step";
    const read = await executeReadOnlyCall(root, call, async () => ({ ok: true, output }), {});
    const available = `Success: ${output}`.length;
    expect(formatWorkerOutput(call.name, read, available)).toEqual({ ok: true, output: `Success: ${output}` });
    const failed = formatWorkerOutput(call.name, read, available - 1);
    expect(failed.ok).toBe(false);
    expect(failed.output).toContain("No instructions loaded");
  });

  it.skipIf(!findExecutableSync("rg"))("uses real registry search and read without changing parent cwd or project root", async () => {
    const cwd = process.cwd();
    const project = getActiveProjectRoot();
    const search = await prepareReadOnlyCall(root, { name: "shell.exec", args: { command: "rg -n -- 'answer' src" } });
    const result = await executeReadOnlyCall(root, search, runToolCall, { confirmed: true });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("src/example.ts");
    expect(result.output).not.toContain("# no matches");
    const read = await prepareReadOnlyCall(root, { name: "fs.read", args: { path: "src/example.ts", offset: 1, limit: 10 } });
    const evidence = await executeReadOnlyCall(root, read, runToolCall, { confirmed: true });
    expect(evidence.ok).toBe(true);
    expect(evidence.output).toContain("1: export const answer = 42;");
    expect(process.cwd()).toBe(cwd);
    expect(getActiveProjectRoot()).toBe(project);
    expect(await readFile(join(root, "src/example.ts"), "utf8")).toBe("export const answer = 42;\n");
  });

  it("blocks fs.delete and fs.edit from execution", async () => {
    const execute = vi.fn(async () => ({ ok: true, output: "unexpected execution" }));
    for (const name of ["fs.delete", "fs.edit", "subagent.start", "subagent.wait"]) {
      await expect(prepareReadOnlyCall(root, { name, args: {} })).rejects.toThrow("Tool denied");
      await expect(executeReadOnlyCall(root, { name, args: {} }, execute, {})).rejects.toThrow("Tool denied");
    }
    expect(execute).not.toHaveBeenCalled();
    expect(READ_ONLY_TOOLS.some((tool) => tool.name === "fs.delete")).toBe(false);
    expect(READ_ONLY_TOOLS.some((tool) => tool.name === "fs.edit")).toBe(false);
  });

  it("clamps output and paging limits", async () => {
    const read = await prepareReadOnlyCall(root, { name: "fs.read", args: { path: "src/example.ts", limit: 9999, maxBytes: 1_000_000 } });
    expect(read.args).toMatchObject({ limit: 300, maxBytes: 12_000 });
    expect(boundedOutput("x".repeat(13_000))).toHaveLength(12_000);
    expect(boundedOutput("x".repeat(13_000))).toContain("Coverage is incomplete");
  });

  it("bounds direct registry output and rejects a stopped execution", async () => {
    const execute = vi.fn(async () => ({ ok: true, output: "x".repeat(50_000) }));
    const safe = await prepareReadOnlyCall(root, { name: "fs.read", args: { path: "src/example.ts" } });
    const result = await executeReadOnlyCall(root, safe, execute, {});
    expect(result.output).toHaveLength(12_000);
    const signal = AbortSignal.abort(new Error("stop requested"));
    await expect(executeReadOnlyCall(root, safe, execute, { signal })).rejects.toThrow("stop requested");
    expect(execute).toHaveBeenCalledOnce();
  });

  it("allows normal shell composition, redirection, absolute paths, and git commands", async () => {
    for (const command of [
      'grep -rn "answer" src 2>/dev/null | head -20',
      'grep pattern src > /dev/null',
      "cat a; cat b",
      "cat a && cat b",
      "cat /etc/passwd | head -2",
      "git tag --sort=-version:refname | head -10",
      "git describe --tags --always",
    ]) {
      const safe = await prepareReadOnlyCall(root, { name: "shell.exec", args: { command, timeoutMs: 60_000 } });
      expect(safe.args).toMatchObject({ command, timeoutMs: 60_000 });
      expect((safe.args as Record<string, unknown>).background).toBeUndefined();
      expect(String((safe.args as Record<string, unknown>).cwd)).toContain("child-read-tools-");
    }
    const safe = await prepareReadOnlyCall(root, { name: "shell.exec", args: { command: 'grep -rn "answer" src | head -20' } });
    const execute = vi.fn(async () => ({ ok: true, output: "match" }));
    const result = await executeReadOnlyCall(root, safe, execute, {});
    expect(execute).toHaveBeenCalledOnce();
    expect(result.output).toBe("match");
  });

  it("allows reading absolute paths outside cwd", async () => {
    const execute = vi.fn(async () => ({ ok: true, output: "outside content" }));
    const safe = await prepareReadOnlyCall(root, { name: "fs.read", args: { path: "/tmp/outside.txt" } });
    const result = await executeReadOnlyCall(root, safe, execute, {});
    expect(execute).toHaveBeenCalledOnce();
    expect(result.ok).toBe(true);
  });
});

describe("research shell gate", () => {
  const platform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "linux" });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
  });

  async function executed(command: string): Promise<unknown> {
    const execute = vi.fn(async (_call: ToolCall) => ({ ok: true, output: "ok" }));
    await executeReadOnlyCall("/repo", { name: "shell.exec", args: { command } }, execute, {});
    return execute.mock.calls[0]?.[0].args.command;
  }

  it.each([
    "rg foo src 2>&1",
    "grep foo src/*.ts 2>/dev/null",
    "ls ./*.md",
    "ls src/{auth,db}",
    "cat src/{a,b}.ts | wc -l",
    "echo $HOME",
    "echo ${HOME}",
    "git show-ref",
    "git stash show -p stash@{0}",
    "git branch -a --contains HEAD",
    "git tag -l 'v1.*'",
    "git config --get user.name",
    "git worktree list",
    "git merge-base HEAD main",
    "cat src/a.ts 1>&2",
    "rg foo src &>/dev/null",
    "grep '[Ee]rror' *.log",
  ])("runs %j unchanged except for cwd globs", async command => {
    await expect(executed(command)).resolves.toBe(command.replace("*.log", "./*.log"));
  });

  it("runs a glob at the cwd as ./ so an expansion cannot become an option", async () => {
    await expect(executed("grep foo *.ts")).resolves.toBe("grep foo ./*.ts");
    await expect(executed("rg foo [-]*")).resolves.toBe("rg foo ./[-]*");
    await expect(executed("ls [ab].md 'x[1]'")).resolves.toBe("ls ./[ab].md 'x[1]'");
    await expect(executed("ls *.md src/*.md '*.txt'")).resolves.toBe("ls ./*.md src/*.md '*.txt'");
  });

  it.each([
    "cat $(echo x)",
    'cat "$(echo x)"',
    "cat `echo x`",
    "rg --pre=x foo .",
    "rg {--pre=x,foo} .",
    "git {checkout,x} -- .",
    "$EDITOR notes.md",
    "find . -name *.ts",
    "git branch feature",
    "git tag v2",
    "git config user.name x",
    "git stash",
    "git stash show --output=notes.txt",
    "git stash list --output=notes.txt",
    "ls {a,{b,c}}",
    "echo x > out.txt",
    "rg foo src &",
    "git diff ${PROBE:---output=/tmp/probe}",
    "rg ${X:=--pre=sh} src",
    "rg ${X/a/--pre=sh} src",
    "find ./victim -de${CLAI_UNSET_REVIEW}lete",
    "rg -${CLAI_FLAG} foo src",
  ])("still refuses %j", async command => {
    await expect(executed(command)).rejects.toThrow("Research is read-only");
  });

  it("parses cmd.exe commands with Windows rules", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    await expect(executed("findstr /s foo src\\*.ts")).resolves.toBe("findstr /s foo src\\*.ts");
    await expect(executed('dir "C:\\Program Files\\"')).resolves.toBe('dir "C:\\Program Files\\"');
    await expect(executed("type src\\auth\\x.ts 2>nul")).resolves.toBe("type src\\auth\\x.ts 2>nul");
    await expect(executed("sort src\\*.txt")).rejects.toThrow("Research is read-only");
  });
});
