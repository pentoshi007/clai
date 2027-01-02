import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionRequest, CompletionResult, NativeToolCall, ToolCall } from "../../src/types.js";

vi.mock("../../src/llm/router.js", () => ({ streamWithProvider: vi.fn() }));
vi.mock("../../src/llm/capability/tool-dialect.js", () => ({ resolveToolDialect: vi.fn(() => "openai") }));
vi.mock("../../src/store/context-limits.js", () => ({ customContextLimit: vi.fn(() => undefined) }));
vi.mock("../../src/llm/context-windows.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/llm/context-windows.js")>(),
  effectiveContextWindowTokens: vi.fn(() => 128_000), modelMaxOutputTokens: vi.fn(() => 4096),
}));

import { streamWithProvider } from "../../src/llm/router.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { runSubagentTool, sharedTreeGitRefusal, subagentWriteOwner, withMainVerificationLane } from "../../src/agent/subagents/tools.js";
import type { SubagentRun } from "../../src/agent/subagents/types.js";
import { FileSubagentStore } from "../../src/store/subagents.js";
import { runToolCall } from "../../src/tools/registry.js";
import { fileMcpRuntime } from "../helpers/mcp-file-server.js";
import type { McpRuntime } from "../../src/mcp/runtime.js";
import { executeHackerCall, prepareHackerCall, type HackerCallContext } from "../../src/agent/subagents/hacker-tools.js";
import { HackerReferenceGate } from "../../src/agent/subagents/hacker-references.js";
import { HackerScopeGuard } from "../../src/agent/subagents/hacker-scope-guard.js";

const posix = process.platform !== "win32";
const SESSION = "happy-path";
const IMPLEMENT_REPORT = "Status: complete\n## Summary\nMade the assigned change inside the owned scope.\n## Changes\n- src/auth/login.ts: updated the owned files.\n## Verification\nRan npm test: passed.\n## Handoff\nNone.";
const RESEARCH_REPORT = "Status: complete\n## Findings\nThe entry point is src/index.ts.\n## Evidence\nsrc/index.ts:1 exports the app.\n## Next steps\nNone.\n## Coverage gaps\nNone.";
const REFUSALS = [
  "Write denied", "Stale write refused", "before overwriting it", "can overwrite other agents' work", "Installing from a worktree",
  "Blocked while subagents", "Too large to keep a revert copy", "Command denied", "Tool denied", "Denied by the session permission policy",
  "Blocked:", "MCP writes from a worktree child", "is read-only", "unresolved destination", "is offline", "OUT_OF_SCOPE",
];

type Step = readonly NativeToolCall[] | Promise<void>;

interface Script {
  readonly steps: Step[];
  readonly report: string;
  readonly requests: CompletionRequest[];
}

const completion = (text: string, toolCalls?: readonly NativeToolCall[]): CompletionResult =>
  ({ provider: "openai", model: "gpt-4.1", text, toolCalls: toolCalls ? [...toolCalls] : undefined, finishReason: toolCalls ? "tool_calls" : "stop" });

let calls = 0;
const call = (name: string, args: Record<string, unknown>): NativeToolCall => ({ id: `call-${++calls}`, name, args });
const shell = (command: string) => call("shell.exec", { command });
const PYTHON_PRINT = "python3 - <<'EOF'\nprint('parsed', 2)\nEOF";

function refusalsIn(texts: readonly string[]): string[] {
  return texts.filter((text) => REFUSALS.some((refusal) => text.includes(refusal)));
}

const toolResults = (script: Script): string[] =>
  (script.requests.at(-1)?.messages ?? []).filter((message) => message.role === "tool").map((message) => message.content);

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, stdio: "pipe" }).toString("utf8");

function write(root: string, path: string, text: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
}

describe("zero-refusal flows", () => {
  const dirs: string[] = [];
  const scripts = new Map<string, Script>();
  const managers: SubagentManager[] = [];
  let root: string;
  let runtime: McpRuntime | undefined;

  const temporary = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };

  function script(marker: string, steps: Step[], report = IMPLEMENT_REPORT): Script {
    const created = { steps, report, requests: [] };
    scripts.set(marker, created);
    return created;
  }

  function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => { open = resolve; });
    return { wait, open };
  }

  function manager(): SubagentManager {
    const created = new SubagentManager(SESSION, {
      identity: () => "developer", store: new FileSubagentStore(temporary("clai-happy-store-")), authorize: async () => true,
      ...(runtime ? { mcp: runtime } : {}),
    });
    created.setEnabled(true);
    managers.push(created);
    return created;
  }

  async function start(owner: SubagentManager, args: Record<string, unknown>): Promise<string> {
    const context = { manager: owner, provider: "openai" as const, model: "gpt-4.1", cwd: root, mode: "agent" as const };
    const result = await runSubagentTool({ name: "subagent.start", args: { ...args } }, context, new AbortController().signal);
    if (!result.ok) throw new Error(result.output);
    return JSON.parse(result.output.split("\n").slice(1).join("\n")).id as string;
  }

  const settled = async (owner: SubagentManager, id: string): Promise<SubagentRun> => (await owner.wait(id, 30_000))!;

  beforeEach(() => {
    root = temporary("clai-happy-");
    git(root, "init", "-q");
    for (const [key, value] of [["user.email", "test@example.com"], ["user.name", "test"], ["core.autocrlf", "false"]]) git(root, "config", key!, value!);
    write(root, "package.json", `${JSON.stringify({ name: "app", private: true, scripts: { test: "node -e \"console.log('1 passed')\"" } })}\n`);
    write(root, ".gitignore", "*.log\n");
    write(root, "src/index.ts", "export const auth = 1;\nexport const db = 1;\n");
    write(root, "src/auth/login.ts", "export const login = 'v1';\n");
    write(root, "src/auth/session.ts", "export const session = 'v1';\n");
    write(root, "src/db/schema.ts", "export const schema = 'v1';\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
    vi.mocked(streamWithProvider).mockImplementation(async (request) => {
      const text = JSON.stringify(request.messages);
      const found = [...scripts].find(([marker]) => text.includes(marker))?.[1];
      if (!found) throw new Error("no script for request");
      found.requests.push(structuredClone({ ...request, onGenerationProgress: undefined }));
      const step = found.steps.shift();
      if (step instanceof Promise) {
        await step;
        return completion(found.report);
      }
      return step ? completion("", step) : completion(found.report);
    });
  });

  afterEach(async () => {
    for (const owned of managers.splice(0)) owned.dispose();
    await runtime?.closeAll();
    runtime = undefined;
    scripts.clear();
    vi.mocked(streamWithProvider).mockReset();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function childSteps(cwd: string): Step[] {
    return [
      [call("fs.read", { path: "src/db/schema.ts" }), call("fs.read", { path: "src/auth/login.ts" })],
      [call("fs.edit", { path: "src/auth/login.ts", oldText: "'v1'", newText: "'v2'" })],
      [call("fs.write", { path: "src/lib/token.ts", content: "export const token = 'new';\n" })],
      [call("fs.read", { path: "src/auth/session.ts" })],
      [call("fs.write", { path: "src/auth/session.ts", content: "export const session = 'v2';\n" })],
      [shell("npm test 2>&1 | tail -5")],
      [shell("git status"), shell("git diff --stat"), shell("git log -3 --oneline"), shell(PYTHON_PRINT)],
      [call("fs.read", { path: join(cwd, "src/auth/login.ts") })],
    ];
  }

  it.skipIf(!posix)("a shared child reads a sibling's file, edits, claims, rewrites, runs checks and reports without a refusal", async () => {
    const owner = manager();
    const sibling = gate();
    script("[database]", [sibling.wait]);
    const database = await start(owner, { title: "Database", prompt: "[database] Own the schema.", mode: "implement", scope: ["src/db"] });
    const auth = script("[auth-shared]", childSteps(root));
    const id = await start(owner, { title: "Auth", prompt: "[auth-shared] Update login and session.", mode: "implement", scope: ["src/auth"] });
    const run = await settled(owner, id);
    sibling.open();
    await settled(owner, database);
    const results = toolResults(auth);
    expect(results).toHaveLength(12);
    expect(refusalsIn(results)).toEqual([]);
    expect(results[0]).toContain('Owned by "Database"; ask the parent with main.send to change it.');
    expect(results.join("\n")).toContain(`Claimed ${join(root, "src/lib/token.ts")}.`);
    expect(results.join("\n")).toContain("1 passed");
    expect(run).toMatchObject({ status: "completed", integration: { status: "direct" } });
    expect(run.integration?.files.map(({ path, change }) => `${change} ${path}`)).toEqual(["modified src/auth/login.ts", "modified src/auth/session.ts", "added src/lib/token.ts"]);
  }, 60_000);

  it.skipIf(!posix)("a worktree child does the same in its checkout and merges without strays", async () => {
    const owner = manager();
    const sibling = gate();
    script("[database]", [sibling.wait]);
    const database = await start(owner, { title: "Database", prompt: "[database] Own the schema.", mode: "implement", scope: ["src/db"] });
    const auth = script("[auth-worktree]", childSteps("."));
    const id = await start(owner, { title: "Auth", prompt: "[auth-worktree] Update login and session.", mode: "implement", scope: ["src/auth"], isolation: "worktree" });
    const run = await settled(owner, id);
    sibling.open();
    await settled(owner, database);
    const results = toolResults(auth);
    expect(refusalsIn(results)).toEqual([]);
    expect(results[0]).toContain('Owned by "Database"');
    expect(run).toMatchObject({ status: "completed", integration: { status: "applied" } });
    expect(run.integration?.strays).toBeUndefined();
    expect(readFileSync(join(root, "src/lib/token.ts"), "utf8")).toBe("export const token = 'new';\n");
    expect(readFileSync(join(root, "src/auth/session.ts"), "utf8")).toBe("export const session = 'v2';\n");
  }, 60_000);

  it("two shared children with disjoint scopes and one shared file edit in parallel and settle without a refusal", async () => {
    const owner = manager();
    const edits = (name: string, own: string): Step[] => [
      [call("fs.edit", { path: "src/index.ts", oldText: `export const ${name} = 1;`, newText: `export const ${name} = 2;` }), call("fs.write", { path: own, content: `export const ${name}Ready = true;\n` })],
      [shell("npm test")],
    ];
    const first = script("[auth-parallel]", edits("auth", "src/auth/ready.ts"));
    const second = script("[db-parallel]", edits("db", "src/db/ready.ts"));
    const ids = await Promise.all([
      start(owner, { title: "Auth", prompt: "[auth-parallel] Bump auth.", mode: "implement", scope: ["src/auth"], shared: ["src/index.ts"] }),
      start(owner, { title: "Database", prompt: "[db-parallel] Bump db.", mode: "implement", scope: ["src/db"], shared: ["src/index.ts"] }),
    ]);
    const runs = await Promise.all(ids.map((id) => settled(owner, id)));
    expect(runs.map(({ status }) => status)).toEqual(["completed", "completed"]);
    expect(refusalsIn([...toolResults(first), ...toolResults(second)])).toEqual([]);
    expect(readFileSync(join(root, "src/index.ts"), "utf8")).toBe("export const auth = 2;\nexport const db = 2;\n");
  }, 60_000);

  it("the main agent reads, edits, overwrites and commits with no live writer and no refusal", async () => {
    const owner = manager();
    const guard = owner.mainFileGuard;
    const steps: ToolCall[] = [
      { name: "fs.read", args: { path: join(root, "src/auth/login.ts") } },
      { name: "fs.edit", args: { path: join(root, "src/auth/login.ts"), oldText: "'v1'", newText: "'main'" } },
      { name: "fs.read", args: { path: join(root, "src/auth/session.ts") } },
      { name: "fs.write", args: { path: join(root, "src/auth/session.ts"), content: "export const session = 'main';\n" } },
      { name: "shell.exec", args: { command: "git add -A && git commit -qm main-change", cwd: root } },
    ];
    const outputs: string[] = [];
    for (const step of steps) {
      expect([sharedTreeGitRefusal(owner, step), subagentWriteOwner(owner, step)]).toEqual([undefined, undefined]);
      const result = await withMainVerificationLane(owner, step, new AbortController().signal, (text) => outputs.push(text), () => runToolCall(step, { confirmed: true, fileGuard: guard }));
      expect(result.ok).toBe(true);
      outputs.push(result.output);
    }
    expect(refusalsIn(outputs)).toEqual([]);
    expect(git(root, "log", "-1", "--format=%s").trim()).toBe("main-change");
  });

  it("R4: a duplicate research start returns one child, and a shared child deletes its tmp directory and writes through MCP without a refusal", async () => {
    runtime = await fileMcpRuntime(temporary("clai-happy-mcp-"));
    const owner = manager();
    const research = gate();
    script("[research-twice]", [research.wait], RESEARCH_REPORT);
    const first = await start(owner, { title: "Find entry", prompt: "[research-twice] Where is the entry point?" });
    const second = await start(owner, { title: "Find entry", prompt: "[research-twice] Where is the entry point?" });
    expect(second).toBe(first);
    research.open();
    await settled(owner, first);
    expect(owner.list().map(({ id }) => id)).toEqual([first]);
    write(root, "tmp/cache.log", "ignored cache\n");
    write(root, "tmp/build/out.txt", "output\n");
    const path = join(root, "src/auth/mcp.ts");
    const child = script("[auth-r4]", [
      [call("fs.delete", { path: "tmp", recursive: true })],
      [call("mcp.call", { name: "mcp.files.write_file", arguments: { path, content: "export const viaMcp = true;\n" } })],
    ]);
    const id = await start(owner, { title: "Auth", prompt: "[auth-r4] Clean tmp and add the MCP file.", mode: "implement", scope: ["src/auth", "tmp"] });
    const run = await settled(owner, id);
    const results = toolResults(child);
    expect(results).toHaveLength(2);
    expect(refusalsIn(results)).toEqual([]);
    expect([existsSync(join(root, "tmp")), readFileSync(path, "utf8")]).toEqual([false, "export const viaMcp = true;\n"]);
    expect(run.integration?.files.map(({ path: file, change }) => `${change} ${file}`)).toEqual(["added src/auth/mcp.ts", "deleted tmp/build/out.txt", "deleted tmp/cache.log"]);
  }, 60_000);
});

describe.skipIf(!posix)("zero-refusal hacker tester flow", () => {
  let targetDir: string;

  beforeEach(() => {
    targetDir = realpathSync(mkdtempSync(join(tmpdir(), "clai-happy-hacker-")));
  });

  afterEach(() => {
    rmSync(targetDir, { recursive: true, force: true });
  });

  it("writes its debrief, an owned surface, evidence and a shell output, edits its own shared note and runs a parser", async () => {
    const runDir = join(targetDir, ".clai-orchestration", "runs", "tester-1");
    const sharedDir = join(targetDir, "shared");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(sharedDir, { recursive: true });
    const paths = { role: "hacker_tester" as const, targetDir, runDir, sharedDir, ownedSurfaceIds: ["S-001"], parentFindingIds: [], sessionId: "happy-hacker" };
    const context: HackerCallContext = {
      ...paths, requiredReferences: ["operations.md"], references: new HackerReferenceGate(), authorize: async () => true,
      scopeGuard: new HackerScopeGuard({ ...paths, loadScope: async () => undefined }),
    };
    const steps: ToolCall[] = [
      { name: "fs.write", args: { path: join(runDir, "debrief.json"), content: '{"falsifiedClaims":[],"observedDeltas":[],"adjacentPivots":[]}\n' } },
      { name: "fs.write", args: { path: "surfaces/S-001-login.md", content: "# S-001 login\n" } },
      { name: "fs.write", args: { path: "evidence/probe-1.txt", content: "HTTP/1.1 200\n" } },
      { name: "shell.exec", args: { command: 'echo "open 443" > "$CLAI_RUN_DIR/scan.txt"' } },
      { name: "fs.write", args: { path: "shared/tester-note.md", content: "note v1\n" } },
      { name: "fs.edit", args: { path: "shared/tester-note.md", oldText: "v1", newText: "v2" } },
      { name: "shell.exec", args: { command: `python3 - <<'EOF'\nimport json\nprint(json.dumps({"ports": [443]}))\nEOF`, cwd: targetDir } },
    ];
    const outputs: string[] = [];
    for (const step of steps) {
      const result = await executeHackerCall(context, await prepareHackerCall(context, step), runToolCall, {});
      expect(result.ok).toBe(true);
      outputs.push(result.output);
    }
    expect(refusalsIn(outputs)).toEqual([]);
    expect(readFileSync(join(runDir, "scan.txt"), "utf8")).toBe("open 443\n");
    expect(readFileSync(join(sharedDir, "tester-note.md"), "utf8")).toBe("note v2\n");
    expect(outputs.at(-1)).toContain('{"ports": [443]}');
  });
});
