import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeImplementCall, IMPLEMENT_TOOLS, prepareImplementCall, type ImplementCallContext } from "../../src/agent/subagents/implement-tools.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";
import type { SubagentWorkspace } from "../../src/agent/subagents/types.js";

const source = resolve("/repo");
const checkout = resolve("/data/worktrees/abc/child");
const workspace: SubagentWorkspace = { isolation: "worktree", source, checkout, cwd: checkout, base: "a".repeat(40), linked: ["node_modules"] };
const context = (authorize = vi.fn(async () => true)): ImplementCallContext & { authorize: typeof authorize } =>
  ({ workspace, scope: normalizeScope(["src/auth"], source), authorize });

describe("implementation tool confinement", () => {
  it("redirects main-tree and relative writes into the checkout", async () => {
    const ctx = context();
    expect((await prepareImplementCall(ctx, { name: "fs.write", args: { path: join(source, "src/auth/a.ts"), content: "x" } })).args.path).toBe(join(checkout, "src/auth/a.ts"));
    expect((await prepareImplementCall(ctx, { name: "fs.edit", args: { path: "src/auth/a.ts", oldText: "a", newText: "b" } })).args.path).toBe(join(checkout, "src/auth/a.ts"));
  });

  it("rejects writes outside scope, outside the workspace, and into linked dependencies", async () => {
    const ctx = { ...context(), scope: normalizeScope(["src/auth", "node_modules"], source) };
    await expect(prepareImplementCall(ctx, { name: "fs.write", args: { path: "src/db.ts", content: "x" } })).rejects.toThrow(/outside your owned scope/);
    await expect(prepareImplementCall(ctx, { name: "fs.write", args: { path: resolve("/etc/hosts"), content: "x" } })).rejects.toThrow(/outside your workspace/);
    await expect(prepareImplementCall(ctx, { name: "fs.write", args: { path: "node_modules/x/index.js", content: "x" } })).rejects.toThrow(/dependency directory/);
  });

  it("rewrites shell roots, caps timeouts, and never backgrounds", async () => {
    const call = await prepareImplementCall(context(), { name: "shell.exec", args: { command: `cd ${source} && npm test`, timeoutMs: 9_999_999 } });
    expect(call.args).toEqual({ command: `cd ${checkout} && npm test`, cwd: checkout, timeoutMs: 600_000, background: "never" });
  });

  it.each(["git commit -am change", "git status && git push", "npm install", "pnpm add package", "echo value > file", "rm -f src/db.ts"])("rejects direct repository changes from shell: %s", async command => {
    await expect(prepareImplementCall(context(), { name: "shell.exec", args: { command } })).rejects.toThrow();
  });

  it("asks for approval with project-equivalent paths", async () => {
    const ctx = context();
    const execute = vi.fn(async () => ({ ok: true, output: "deleted" }));
    const prepared = await prepareImplementCall(ctx, { name: "fs.delete", args: { path: "src/auth/old.ts" } });
    await executeImplementCall(ctx, prepared, execute, {});
    expect(ctx.authorize).toHaveBeenCalledWith({ name: "fs.delete", args: { path: join(source, "src/auth/old.ts") } }, expect.objectContaining({ level: "confirm" }));
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ args: { path: join(checkout, "src/auth/old.ts") } }), expect.anything());
  });

  it("records a committed shared mutation even when cancellation arrives mid-write", async () => {
    const stop = new AbortController();
    const onMutation = vi.fn();
    const ctx: ImplementCallContext = {
      ...context(), workspace: { isolation: "shared", source, checkout: source, cwd: source }, onMutation,
    };
    const prepared = await prepareImplementCall(ctx, { name: "fs.write", args: { path: "src/auth/a.ts", content: "change" } });
    const execute = async () => {
      stop.abort(new Error("stopped"));
      return { ok: true, output: "written" };
    };
    await expect(executeImplementCall(ctx, prepared, execute, { signal: stop.signal })).rejects.toThrow("stopped");
    expect(onMutation).toHaveBeenCalledWith(join(source, "src/auth/a.ts"));
  });

  it("exposes only coding tools", () => {
    expect(IMPLEMENT_TOOLS.map((tool) => tool.name).sort()).toEqual([
      "fs.append", "fs.delete", "fs.edit", "fs.read", "fs.replaceLines", "fs.write", "fs.writeMany",
      "http.fetch", "image.ocr", "image.view", "pdf.read", "shell.exec", "skill.list", "skill.load", "web.fetch", "web.search",
    ]);
  });
});
