import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeImplementCall, IMPLEMENT_TOOLS, prepareImplementCall, type ImplementCallContext } from "../../src/agent/subagents/implement-tools.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";
import type { SubagentWorkspace } from "../../src/agent/subagents/types.js";
import { EngagementPolicyEngine } from "../../src/safety/engagement-policy.js";
import { releaseSessionScope, saveSessionScope } from "../../src/store/scope.js";
import type { ToolCall } from "../../src/types.js";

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

  it("rewrites shell roots and caps timeouts without forcing foreground-only mode", async () => {
    const call = await prepareImplementCall(context(), { name: "shell.exec", args: { command: `cd ${source} && npm test`, timeoutMs: 9_999_999 } });
    expect(call.args).toEqual({ command: `cd ${checkout} && npm test`, cwd: checkout, timeoutMs: 600_000 });
  });

  describe("POSIX shell commands", () => {
    const platform = process.platform;
    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "linux" });
    });
    afterEach(() => {
      Object.defineProperty(process, "platform", { value: platform });
    });

    const F3_COMMANDS = [
      "npm test",
      "npm test 2>&1",
      "npm test > /dev/null 2>&1",
      "npx vitest run test/auth.test.ts 2>&1 | tail -30",
      "grep -rn foo src/*.ts",
      "ls src/{auth,db}",
      "node --version && echo $SHELL",
      "python3 - <<'EOF'\nimport sys\nif len(sys.argv) > 4:\n    print(sys.argv)\nEOF",
      "git stash list",
      "echo value > file",
      "rm -f src/db.ts",
    ];

    it.each(F3_COMMANDS)("lets a worktree child run ordinary commands: %j", async command => {
      await expect(prepareImplementCall(context(), { name: "shell.exec", args: { command } })).resolves.toMatchObject({ name: "shell.exec" });
    });

    const GIT_REWRITES = [
      "X=1 git commit -am x",
      "env git reset --hard",
      "bash -c 'git checkout -- .'",
      "git status && git push",
      "sudo git clean -fdx",
      "find . -name '*.orig' -exec git rm {} \\;",
      "bash <<'EOF'\ngit reset --hard\nEOF",
      "2>/dev/null bash <<'EOF'\ngit reset --hard\nEOF",
      "cat <<'EOF' | >log.txt bash\ngit checkout -- .\nEOF",
      "git -C packages/lib rebase main",
      "git stash",
      "git stash pop",
      "git branch -D feature",
      "git branch --force main HEAD~1",
      "git branch feature",
      "git tag -d v1",
      "git tag v2",
      "cat <<EOF\n$(git reset --hard)\nEOF",
      "git apply fix.patch",
      "git apply --stat --apply fix.patch",
      "git worktree add ../x",
      "git submodule update --init",
      "git reflog expire --all",
      "git notes add -m note",
    ];

    it.each(GIT_REWRITES)("refuses git commands that rewrite shared state: %j", async command => {
      await expect(prepareImplementCall(context(), { name: "shell.exec", args: { command } }))
        .rejects.toThrow(/^git [\w-]+ can overwrite other agents' work or shared history; only the parent runs it\. Report the needed step under Handoff\.$/);
    });

    const GIT_READS = [
      "git show-ref", "git ls-remote origin", "git diff-index HEAD", "git add src/x.ts", "git status", "git log -3 --oneline",
      "git stash show -p", "git branch --list", "git branch --show-current", "git tag -l", "git tag -v v1", "git apply --check fix.patch",
      "git worktree list", "git submodule status", "git reflog", "git notes", "git fetch origin",
      "cat <<'EOF'\n$(git reset --hard)\nEOF",
      "cat <<EOF\ngit reset --hard\nEOF",
      "npm install --dry-run",
    ];

    it.each(GIT_READS)("runs git commands outside the refusal table: %j", async command => {
      await expect(prepareImplementCall(context(), { name: "shell.exec", args: { command } })).resolves.toMatchObject({ name: "shell.exec" });
    });

    const DEPENDENCY_CHANGES = [
      "npm i", "npm install left-pad", "npm ci", "pnpm add zod", "yarn", "yarn --frozen-lockfile", "yarn add react", "bun install",
      "pip install requests", "pip3 uninstall requests", "python -m pip install requests", "python3 -m pip install -e .", "uv pip install httpx",
      "uv add httpx", "poetry add httpx", "pipenv install", "cargo add serde", "go get example.com/x", "go mod tidy",
      "gem install rails", "bundle install", "composer require monolog/monolog", "dotnet add package Serilog",
    ];

    it.each(DEPENDENCY_CHANGES)("refuses dependency changes from a worktree checkout: %j", async command => {
      await expect(prepareImplementCall(context(), { name: "shell.exec", args: { command } }))
        .rejects.toThrow("Installing from a worktree changes the main tree's dependencies. Report the needed change under Handoff.");
    });

    it.each(["npm run build", "pnpm test", "yarn test", "yarn --version", "yarn -v", "yarn --help", "cargo test", "go test ./...", "uv run pytest", "python3 -m pytest", "pip list"])(
      "runs package scripts and checks that leave dependencies alone: %j",
      async command => {
        await expect(prepareImplementCall(context(), { name: "shell.exec", args: { command } })).resolves.toMatchObject({ name: "shell.exec" });
      },
    );

    it("allows node -e writes into the main tree, which only an OS sandbox could stop", async () => {
      const command = `node -e "require('fs').writeFileSync('${source}/src/db/x.ts', 'x')"`;
      await expect(prepareImplementCall(context(), { name: "shell.exec", args: { command } })).resolves.toMatchObject({ name: "shell.exec" });
    });
  });

  it("asks for approval with project-equivalent paths", async () => {
    const ctx = context();
    const execute = vi.fn(async () => ({ ok: true, output: "deleted" }));
    const prepared = await prepareImplementCall(ctx, { name: "fs.delete", args: { path: "src/auth/old.ts" } });
    const signal = new AbortController().signal;
    await executeImplementCall(ctx, prepared, execute, { signal });
    expect(ctx.authorize).toHaveBeenCalledWith({ name: "fs.delete", args: { path: join(source, "src/auth/old.ts") } }, expect.objectContaining({ level: "confirm" }), { signal });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ args: { path: join(checkout, "src/auth/old.ts") } }), expect.anything());
  });

  it("applies the session engagement scope to web.fetch and curl", async () => {
    const scoped = `implement-scope-${process.pid}-${Date.now()}`;
    const unscoped = `${scoped}-none`;
    await saveSessionScope(scoped, { authorizedTargets: ["api.example.test"], excludedTargets: ["excluded.example.test"] });
    await saveSessionScope(unscoped, { authorizedTargets: [] });
    try {
      const engagement = (sessionId: string) => ({ sessionId, engine: new EngagementPolicyEngine(), signal: new AbortController().signal });
      const execute = vi.fn(async () => ({ ok: true, output: "ran" }));
      const ctx: ImplementCallContext = { ...context(), engagement: engagement(scoped) };
      const fetch: ToolCall = { name: "web.fetch", args: { url: "https://excluded.example.test/" } };
      const curl = await prepareImplementCall(ctx, { name: "shell.exec", args: { command: "curl -s https://excluded.example.test/" } });
      const unlisted = await prepareImplementCall(ctx, { name: "shell.exec", args: { command: "curl -s https://other.example.test/" } });
      const excludedText = "OUT_OF_SCOPE: tool call was not run for excluded.example.test: target is explicitly excluded: excluded.example.test.";
      await expect(executeImplementCall(ctx, fetch, execute, {})).rejects.toThrow(excludedText);
      await expect(executeImplementCall(ctx, curl, execute, {})).rejects.toThrow(excludedText);
      await expect(executeImplementCall(ctx, unlisted, execute, {})).rejects.toThrow("target is not authorized: other.example.test");
      expect(execute).not.toHaveBeenCalled();
      const open: ImplementCallContext = { ...context(), engagement: engagement(unscoped) };
      await expect(executeImplementCall(open, fetch, execute, {})).resolves.toMatchObject({ ok: true, output: "ran" });
      await expect(executeImplementCall(open, curl, execute, {})).resolves.toMatchObject({ ok: true, output: "ran" });
    } finally {
      await releaseSessionScope(scoped).catch(() => undefined);
      await releaseSessionScope(unscoped).catch(() => undefined);
    }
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

  it("does not write when cancellation arrives while the claim is being granted", async () => {
    const stop = new AbortController();
    const grantClaims = vi.fn(async () => {
      stop.abort(new Error("stopped"));
      return { ok: true as const };
    });
    const ctx: ImplementCallContext = { ...context(), workspace: { isolation: "shared", source, checkout: source, cwd: source }, grantClaims };
    const prepared = await prepareImplementCall(ctx, { name: "fs.write", args: { path: "src/auth/new.ts", content: "x" } });
    const execute = vi.fn(async () => ({ ok: true, output: "written" }));
    await expect(executeImplementCall(ctx, prepared, execute, { signal: stop.signal })).rejects.toThrow("stopped");
    expect(grantClaims).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it("exposes only coding tools", () => {
    expect(IMPLEMENT_TOOLS.map((tool) => tool.name).sort()).toEqual([
      "fs.append", "fs.delete", "fs.edit", "fs.read", "fs.replaceLines", "fs.write", "fs.writeMany",
      "image.ocr", "image.view", "pdf.read", "shell.exec", "skill.list", "skill.load", "web.fetch", "web.search",
    ]);
  });
});

describe("implementation writes under the OS temp directory", () => {
  let base: string | undefined;
  afterEach(() => {
    if (base) rmSync(base, { recursive: true, force: true });
    base = undefined;
  });

  it("does not treat a main-tree path spelled through an alias as scratch", async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "clai-alias-")));
    const main = join(base, "repo");
    const child = join(base, "checkout");
    mkdirSync(join(main, "src", "auth"), { recursive: true });
    mkdirSync(child);
    symlinkSync(main, join(base, "alias"), process.platform === "win32" ? "junction" : "dir");
    const ctx: ImplementCallContext = {
      workspace: { isolation: "worktree", source: main, checkout: child, cwd: child, base: "a".repeat(40), linked: [] },
      scope: normalizeScope(["src/auth"], main), authorize: vi.fn(async () => true),
    };
    await expect(prepareImplementCall(ctx, { name: "fs.write", args: { path: join(base, "alias", "src", "auth", "a.ts"), content: "x" } }))
      .rejects.toThrow(/outside your workspace/);
    await expect(prepareImplementCall(ctx, { name: "fs.write", args: { path: join(base, "notes.txt"), content: "x" } })).resolves.toMatchObject({ name: "fs.write" });
    symlinkSync(child, join(base, "checkout-alias"), process.platform === "win32" ? "junction" : "dir");
    const restricted: ImplementCallContext = { ...ctx, checkClaims: async () => ({ ok: false, reason: "Write denied: owned by sibling" }) };
    await expect(prepareImplementCall(restricted, { name: "fs.write", args: { path: join(base, "checkout-alias", "src", "other.ts"), content: "x" } }))
      .rejects.toThrow(/owned by sibling/);
  });

  it("checks ownership on delegated literal scripts such as xargs sh -c", async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "clai-delegated-")));
    const owned = join(base, "owned.txt");
    const command = process.platform === "win32" ? 'printf x | xargs sh -c "printf x > owned.txt"' : "printf x | xargs sh -c 'printf x > owned.txt'";
    const ctx: ImplementCallContext = {
      workspace: { isolation: "shared", source: base, checkout: base, cwd: base, linked: [] },
      scope: normalizeScope(["src"], base),
      claimOwner: (path) => (path === owned ? { session: "s", id: "b", title: "Other" } : undefined),
    };
    await expect(prepareImplementCall(ctx, { name: "shell.exec", args: { command } }))
      .rejects.toThrow(/belongs to subagent "Other"/);
  });
});
