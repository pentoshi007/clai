import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SubagentManager, type SubagentWorkspaceOps } from "../../src/agent/subagents/manager.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";
import type { SubagentAssignment, SubagentIntegration, SubagentStore, SubagentWorkerInput, SubagentWorkspace } from "../../src/agent/subagents/types.js";
import { gitExecutable } from "../../src/os/git-executable.js";
import { FileGuard, fileVersions } from "../../src/tools/fs/file-versions.js";
import { fileKey } from "../../src/tools/fs.js";
import { claimRegistry } from "../../src/agent/subagents/claims.js";
import { sharedTreeEnv, sharedTreeGitRefusal } from "../../src/agent/subagents/tools.js";
import { restoreSubagentRun, sanitizeSubagentRun } from "../../src/store/subagents.js";

vi.mock("node:child_process", async (load) => {
  const actual = await load<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile), spawn: vi.fn(actual.spawn) };
});

vi.mock("../../src/os/git-executable.js", async (load) => {
  const actual = await load<typeof import("../../src/os/git-executable.js")>();
  return { ...actual, gitExecutable: vi.fn(actual.gitExecutable) };
});

const cwd = resolve("/repo");
const REPORT = `Status: complete
## Summary
Implemented the assigned change inside the owned scope and verified it.
## Changes
- src/auth/login.ts: validates the session token.
## Verification
npx tsc --noEmit passed.
## Handoff
None.`;

const implement = (title: string, ...scope: string[]): SubagentAssignment => ({
  title, prompt: `Fix ${title}`, cwd, provider: "openai", model: "test", mode: "implement", scope: normalizeScope(scope, cwd),
});

function harness(integration: SubagentIntegration = { status: "applied", files: [{ path: "src/auth/login.ts", change: "modified" }] }, identity: "developer" | "hacker" = "developer", isolation: "worktree" | "shared" = "worktree") {
  const work: { input: SubagentWorkerInput; resolve: (report: string) => void; reject: (error: Error) => void }[] = [];
  const ops = {
    prepare: vi.fn(async ({ id }: { id: string }): Promise<SubagentWorkspace> => isolation === "shared"
      ? { isolation: "shared", source: cwd, checkout: cwd, cwd }
      : { isolation: "worktree", source: cwd, checkout: join("/data/worktrees", id), cwd: join("/data/worktrees", id), base: "a".repeat(40) }),
    integrate: vi.fn(async (_workspace: SubagentWorkspace, options: { hold?: boolean; force?: boolean }): Promise<SubagentIntegration> =>
      options.hold ? { status: "held", files: integration.files } : options.force ? { status: "applied", files: integration.files } : integration),
    remove: vi.fn(async () => undefined),
    available: vi.fn(async () => true),
    lease: vi.fn(async () => undefined),
    syncPatch: vi.fn(async () => undefined),
    rebase: vi.fn(async (workspace: SubagentWorkspace) => ({ workspace: { ...workspace, base: "b".repeat(40) }, conflicts: ["src/auth/login.ts"] })),
  } satisfies SubagentWorkspaceOps;
  const store = {
    load: () => [],
    save: vi.fn(),
    remove: vi.fn(),
    patchPath: (session: string, id: string) => join("/data/patches", session, `${id}.patch`),
  } satisfies SubagentStore;
  const requestSecret = vi.fn(async () => undefined);
  const manager = new SubagentManager("parent", {
    identity: () => identity,
    requestSecret,
    store,
    workspaces: ops,
    worker: (input) => new Promise<string>((resolvePromise, reject) => {
      work.push({ input, resolve: resolvePromise, reject });
      pending.push(() => reject(new Error("cleanup")));
    }),
  });
  manager.setEnabled(true);
  managers.push(manager);
  return { manager, work, ops, requestSecret, store };
}

const managers: SubagentManager[] = [];
const pending: (() => void)[] = [];
const settle = async () => { for (let index = 0; index < 12; index += 1) await Promise.resolve(); await new Promise((done) => setTimeout(done, 25)); };
const ready = <T>(check: () => T) => vi.waitFor(check, { timeout: 10_000, interval: 5 });

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose();
  for (const release of pending.splice(0)) release();
  await settle();
});

describe("implementation subagents in the manager", () => {
  it("requires a scope and rejects overlapping live ownership", () => {
    const { manager } = harness();
    expect(() => manager.start({ ...implement("auth", "src/auth"), scope: undefined })).toThrow(/require a scope/);
    manager.start(implement("auth", "src/auth"));
    expect(() => manager.start(implement("login", "src/auth/login.ts"))).toThrow(/overlaps running subagent "auth"/);
    expect(manager.start(implement("db", "src/db")).mode).toBe("implement");
  });

  it("reports a live shared child's files as owned and lets the parent edit a worktree child's files", async () => {
    const { manager, work } = harness(undefined, "developer", "shared");
    const run = manager.start(implement("auth", "src/auth"));
    expect(manager.ownerOf(join(cwd, "src/auth/login.ts"))?.id).toBe(run.id);
    expect(manager.ownerOf(join(cwd, "src/db/index.ts"))).toBeUndefined();
    await ready(() => expect(work[0]).toBeDefined());
    work[0]!.resolve(REPORT);
    await manager.wait(run.id);
    await ready(() => expect(manager.ownerOf(join(cwd, "src/auth/login.ts"))).toBeUndefined());
    expect(manager.ownerOf(join(cwd, "src/auth/login.ts"))).toBeUndefined();
    const worktree = harness();
    worktree.manager.start(implement("db", "src/db"));
    await ready(() => expect(worktree.work[0]).toBeDefined());
    expect(worktree.manager.ownerOf(join(cwd, "src/db/index.ts"))).toBeUndefined();
  });

  it("merges a claimed file as part of the child's scope and keeps claims across a store round trip", async () => {
    const { manager, work, ops } = harness();
    const first = manager.start(implement("auth", "src/auth"));
    await ready(() => expect(work[0]).toBeDefined());
    const claimed = join(cwd, "src/shared/util.ts");
    await expect(work[0]!.input.claims!.grant([claimed], "fs.write")).resolves.toEqual({ ok: true, note: `Claimed ${claimed}.` });
    expect(manager.get(first.id)?.claims).toEqual([claimed]);
    work[0]!.resolve(REPORT);
    await manager.wait(first.id);
    expect(ops.integrate.mock.calls[0]?.[1]).toMatchObject({ scope: [...normalizeScope(["src/auth"], cwd), claimed] });
    const restored = restoreSubagentRun(JSON.parse(JSON.stringify(sanitizeSubagentRun(manager.get(first.id)!))), "parent");
    expect(restored?.claims).toEqual([claimed]);
  });

  it("keeps a disposed manager's settling child's claims until its attempt ends", async () => {
    const { manager, work } = harness(undefined, "developer", "shared");
    const run = manager.start(implement("auth", "src/auth"));
    await ready(() => expect(work[0]).toBeDefined());
    const claimed = join(cwd, "lib/util.ts");
    await work[0]!.input.claims!.grant([claimed], "fs.write");
    manager.dispose();
    const owned = () => claimRegistry.ownerOf(claimed, { includeDescendants: false, sharedModeOnly: false });
    expect(owned()?.id).toBe(run.id);
    const next = harness(undefined, "developer", "shared");
    expect(() => next.manager.start(implement("util", "lib"))).toThrow(/overlaps running subagent "auth"/);
    work[0]!.reject(new Error("stopped"));
    await ready(() => expect(owned()).toBeUndefined());
    expect(owned()).toBeUndefined();
    expect(next.manager.start(implement("util", "lib")).mode).toBe("implement");
  });

  it("prepares an isolated workspace, passes siblings, and integrates a completed child", async () => {
    const { manager, work, ops } = harness();
    const first = manager.start(implement("auth", "src/auth"));
    manager.start(implement("db", "src/db"));
    await ready(() => expect(work).toHaveLength(2));
    expect(ops.prepare).toHaveBeenCalledTimes(2);
    const authWork = work.find((entry) => entry.input.run.id === first.id)!;
    expect(authWork.input.workspace?.isolation).toBe("worktree");
    expect(authWork.input.siblings?.().map((sibling) => sibling.title)).toEqual(["db"]);
    authWork.resolve(REPORT);
    const settled = await manager.wait(first.id);
    expect(settled).toMatchObject({ status: "completed", integration: { status: "applied" } });
    expect(ops.integrate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ hold: false }));
    await ready(() => expect(ops.remove).toHaveBeenCalledTimes(1));
    expect(ops.remove).toHaveBeenCalledTimes(1);
  });

  it("retains the failed integration and its ownership after report delivery until an explicit decision", async () => {
    const { manager, work, ops } = harness();
    const run = manager.start(implement("auth", "src/auth"));
    await ready(() => expect(work[0]).toBeDefined());
    ops.integrate.mockRejectedValueOnce(new Error("Integration unavailable"));
    work[0]!.resolve(REPORT);
    expect(await manager.wait(run.id)).toMatchObject({ status: "completed", integration: { status: "failed" } });
    expect(ops.syncPatch).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ status: "failed" }), join("/data/patches", "parent", `${run.id}.patch`));
    manager.acknowledgeResult(run.id, run.attempt);
    expect(() => manager.start(implement("again", "src/auth/session.ts"))).toThrow(/await integration/);
    await expect(manager.integrate(run.id, "discard", 2)).rejects.toThrow(/Stale attempt/);
    expect(ops.remove).not.toHaveBeenCalled();
    await manager.integrate(run.id, "discard", 1);
    expect(ops.remove).toHaveBeenCalledOnce();
  });

  it("frees the scope of purged children, keeping a running child's claim until its worker ends", async () => {
    const { manager, work } = harness();
    const held = manager.start(implement("auth", "src/auth"));
    await ready(() => expect(work[0]).toBeDefined());
    work[0]!.reject(new Error("provider failed"));
    expect(await manager.wait(held.id)).toMatchObject({ integration: { status: "held" } });
    const running = manager.start(implement("db", "src/db"));
    await ready(() => expect(work[1]).toBeDefined());
    manager.purge();
    await ready(() => expect(manager.ownerOf(join(cwd, "src/auth/session.ts"))).toBeUndefined());
    expect(() => manager.start(implement("again", "src/auth/session.ts"))).not.toThrow();
    expect(() => manager.start(implement("db-next", "src/db/pool.ts"))).toThrow(/overlaps running subagent "db"/);
    work[1]!.reject(new Error("Subagent history purged"));
    await ready(() => expect(() => manager.start(implement("db-next", "src/db/pool.ts"))).not.toThrow());
    expect(running.id).not.toBe(held.id);
    expect(() => manager.start(implement("db-next", "src/db/pool.ts"))).not.toThrow();
  });

  it("holds changes from failed children until the parent applies or discards them", async () => {
    const { manager, work, ops } = harness();
    const run = manager.start(implement("auth", "src/auth"));
    await ready(() => expect(work[0]).toBeDefined());
    work[0]!.reject(new Error("provider failed"));
    const failed = await manager.wait(run.id);
    expect(failed).toMatchObject({ status: "error", integration: { status: "held" } });
    expect(ops.remove).not.toHaveBeenCalled();
    expect(() => manager.start(implement("again", "src/auth/session.ts"))).toThrow(/await integration/);
    const applied = await manager.integrate(run.id, "apply");
    expect(applied.integration?.status).toBe("applied");
    expect(ops.integrate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ force: true }));
    expect(ops.remove).toHaveBeenCalledTimes(1);
    await expect(manager.integrate(run.id, "discard")).rejects.toThrow(/already applied/);
    expect(manager.start(implement("again", "src/auth/session.ts")).status).toBe("running");
  });

  it("prevents a restart or competing action during manual integration", async () => {
    const { manager, work, ops } = harness();
    const run = manager.start(implement("auth", "src/auth"));
    await ready(() => expect(work[0]).toBeDefined());
    work[0]!.reject(new Error("provider failed"));
    await manager.wait(run.id);
    let finish!: (value: SubagentIntegration) => void;
    ops.integrate.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const applying = manager.integrate(run.id, "apply");
    await settle();
    expect(() => manager.restart(run.id)).toThrow(/integration to settle/);
    await expect(manager.integrate(run.id, "discard")).rejects.toThrow(/integration to settle/);
    finish({ status: "applied", files: [] });
    expect((await applying).integration?.status).toBe("applied");
    expect(manager.restart(run.id)).toMatchObject({ status: "running", recovery: "history" });
    await ready(() => expect(ops.prepare).toHaveBeenCalledTimes(2));
    expect(ops.prepare).toHaveBeenCalledTimes(2);
    expect(work[1]!.input.checkpoint).toBeUndefined();
  });

  it("holds an implementation result if stopped while automatic integration is queued", async () => {
    const { manager, work, ops } = harness();
    const blocker = manager.start(implement("auth", "src/auth"));
    const queued = manager.start(implement("db", "src/db"));
    await ready(() => expect(work).toHaveLength(2));
    const byId = (id: string) => work.find((entry) => entry.input.run.id === id)!;
    let finish!: (value: SubagentIntegration) => void;
    ops.integrate.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    byId(blocker.id).resolve(REPORT);
    await ready(() => expect(ops.integrate).toHaveBeenCalledTimes(1));
    manager.stop(blocker.id);
    expect(manager.get(blocker.id)?.status).toBe("running");
    byId(queued.id).resolve(REPORT);
    await ready(() => expect(manager.get(queued.id)?.status).toBe("running"));
    manager.stop(queued.id);
    expect(manager.get(queued.id)?.status).toBe("stopping");
    finish({ status: "applied", files: [] });
    expect(await manager.wait(blocker.id)).toMatchObject({ status: "completed" });
    expect(await manager.wait(queued.id)).toMatchObject({ status: "stopped", integration: { status: "held" } });
    expect(ops.integrate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ hold: true }));
    expect(() => manager.restart(queued.id, undefined, { fresh: true })).toThrow(/retained worktree/);
  });

  it("keeps conflicting changes for review and discards them on request", async () => {
    const { manager, work, ops } = harness({ status: "conflict", files: [{ path: "src/auth/login.ts", change: "modified" }], conflicts: ["src/auth/login.ts"] });
    const run = manager.start(implement("auth", "src/auth"));
    await ready(() => expect(work[0]).toBeDefined());
    work[0]!.resolve(REPORT);
    expect((await manager.wait(run.id)).integration).toMatchObject({ status: "conflict", conflicts: ["src/auth/login.ts"] });
    const discarded = await manager.integrate(run.id, "discard");
    expect(discarded.integration?.status).toBe("discarded");
    expect(ops.remove).toHaveBeenCalledTimes(1);
  });

  it("keeps an applied result and reports a failed checkout cleanup in its detail", async () => {
    const { manager, work, ops } = harness();
    const cleanup = "Cleanup stopped: could not remove link /data/worktrees/x/node_modules; the checkout was kept.";
    ops.remove.mockRejectedValueOnce(new Error(cleanup));
    const run = manager.start(implement("auth", "src/auth"));
    await ready(() => expect(work[0]).toBeDefined());
    work[0]!.resolve(REPORT);
    expect((await manager.wait(run.id)).integration).toMatchObject({ status: "applied", detail: `Applied. ${cleanup}` });
  });

  it("refreshes the lease, saves held changes at the store's patch path, and clears the patch on discard", async () => {
    const { manager, work, ops } = harness();
    const run = manager.start(implement("auth", "src/auth"));
    await ready(() => expect(work[0]).toBeDefined());
    work[0]!.reject(new Error("provider failed"));
    expect((await manager.wait(run.id)).integration?.status).toBe("held");
    const patch = join("/data/patches", "parent", `${run.id}.patch`);
    const checkout = expect.objectContaining({ checkout: join("/data/worktrees", run.id) });
    expect(ops.lease).toHaveBeenCalledWith(checkout, "parent");
    expect(ops.integrate).toHaveBeenLastCalledWith(checkout, expect.objectContaining({ hold: true, patch }));
    expect(ops.syncPatch).toHaveBeenLastCalledWith(checkout, expect.objectContaining({ status: "held" }), patch);
    await manager.integrate(run.id, "discard");
    expect(ops.syncPatch).toHaveBeenLastCalledWith(checkout, expect.objectContaining({ status: "discarded" }), patch);
  });

  it("returns the running child for an identical start and runs it once", async () => {
    const { manager, work } = harness();
    const first = manager.start(implement("auth", "src/auth"));
    expect(manager.start(implement("auth", "src/auth"))).toMatchObject({ id: first.id, status: "running" });
    await ready(() => expect(work).toHaveLength(1));
    expect(work).toHaveLength(1);
    expect(manager.list()).toHaveLength(1);
    work[0]!.resolve(REPORT);
    await manager.wait(first.id);
    expect(manager.start(implement("auth", "src/auth")).id).not.toBe(first.id);
  });

  it("treats a start with a different write policy as a new assignment, and an explicit default as the same", async () => {
    const { manager } = harness();
    const first = manager.start(implement("policy", "src/policy"));
    expect(manager.start({ ...implement("policy", "src/policy"), isolation: "shared" }).id).toBe(first.id);
    expect(() => manager.start({ ...implement("policy", "src/policy"), fixedScope: true })).toThrow(/overlap/i);
    expect(() => manager.start({ ...implement("policy", "src/policy"), sharedFiles: [resolve(cwd, "src/index.ts")] })).toThrow(/overlap/i);
  });

  it("names the files a partial merge wrote and merges declared shared files with the scope", async () => {
    const shared = resolve(cwd, "src/routes.ts");
    const { manager, work, ops } = harness({
      status: "held", strays: ["docs/partial-merge.md"],
      files: [{ path: "src/partial/merged.ts", change: "modified" }, { path: "docs/partial-merge.md", change: "added" }],
    });
    const run = manager.start({ ...implement("partial", "src/partial"), sharedFiles: [shared] });
    await ready(() => expect(work[0]).toBeDefined());
    work[0]!.resolve(REPORT);
    await manager.wait(run.id);
    await ready(() => expect(ops.integrate).toHaveBeenCalled());
    expect(ops.integrate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ scope: expect.arrayContaining([shared]) }));
    expect(fileVersions.writerOf(fileKey(resolve(cwd, "src/partial/merged.ts")))).toBe("partial (merge)");
    expect(fileVersions.writerOf(fileKey(resolve(cwd, "docs/partial-merge.md")))).toBeUndefined();
    await manager.integrate(run.id, "apply");
    expect(ops.integrate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ force: true, pending: ["docs/partial-merge.md"] }));
  });

  it("settles a worktree child when its patch path cannot be resolved", async () => {
    const { manager, work, store } = harness();
    store.patchPath = () => { throw new Error("Unsafe subagent history directory"); };
    const run = manager.start(implement("patchless", "src/patchless"));
    await ready(() => expect(work[0]).toBeDefined());
    work[0]!.resolve(REPORT);
    await expect(manager.wait(run.id)).resolves.toMatchObject({ status: "completed", integration: { status: "applied" } });
  });

  it("gives write-capable children a guard, counts their attempt as writer activity and names merged files", async () => {
    const { manager, work } = harness();
    const first = manager.start(implement("auth", "src/auth"));
    manager.start({ title: "Research", prompt: "Read", cwd, provider: "openai", model: "test" });
    await ready(() => expect(work).toHaveLength(2));
    const writer = work.find((entry) => entry.input.run.title === "auth")!;
    const researcher = work.find((entry) => entry.input.run.title === "Research")!;
    expect(writer.input.fileGuard).toBeInstanceOf(FileGuard);
    expect(researcher.input.fileGuard).toBeUndefined();
    expect(fileVersions.guarded(process.hrtime.bigint())).toBe(true);
    const stampedBeforeEnd = process.hrtime.bigint();
    researcher.resolve("Status: complete\n## Findings\nNone.");
    writer.resolve(REPORT);
    await manager.wait(first.id);
    await ready(() => expect(fileVersions.writerOf(fileKey(resolve(cwd, "src/auth/login.ts")))).toBe("auth (merge)"));
    expect(fileVersions.writerOf(fileKey(resolve(cwd, "src/auth/login.ts")))).toBe("auth (merge)");
    expect(fileVersions.guarded(stampedBeforeEnd)).toBe(true);
    expect(fileVersions.guarded(process.hrtime.bigint())).toBe(false);
    expect(manager.mainFileGuard).toBe(manager.mainFileGuard);
  });

  it("keeps research children free of workspaces", async () => {
    const { manager, ops } = harness();
    manager.start({ title: "Research", prompt: "Read", cwd, provider: "openai", model: "test" });
    await settle();
    expect(ops.prepare).not.toHaveBeenCalled();
    expect(() => manager.start({ title: "Bad", prompt: "Read more", cwd, provider: "openai", model: "test", scope: ["/repo/src"] })).toThrow(/only to implementation/);
  });

  it("works in place and spawns no git process when git is not installed", async () => {
    vi.mocked(gitExecutable).mockReturnValue(undefined);
    const project = realpathSync(mkdtempSync(join(tmpdir(), "clai-no-git-")));
    const inputs: SubagentWorkerInput[] = [];
    const manager = new SubagentManager("parent", {
      identity: () => "developer",
      worker: (input) => new Promise<string>((_resolve, reject) => {
        inputs.push(input);
        pending.push(() => reject(new Error("cleanup")));
      }),
    });
    manager.setEnabled(true);
    managers.push(manager);
    try {
      manager.start({ title: "auth", prompt: "Fix auth", cwd: project, provider: "openai", model: "test", mode: "implement", scope: normalizeScope(["src"], project) });
      await vi.waitFor(() => expect(inputs).toHaveLength(1));
      expect(inputs[0]!.workspace).toEqual({ isolation: "shared", source: project, checkout: project, cwd: project });
      const gitRuns = [...vi.mocked(execFile).mock.calls, ...vi.mocked(spawn).mock.calls]
        .filter(([file]) => /(?:^|[\\/])git(?:\.exe)?$/i.test(String(file)));
      expect(gitRuns).toEqual([]);
    } finally {
      vi.mocked(gitExecutable).mockReset();
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("prepares a shared workspace by default and a worktree on request", async () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "clai-isolation-")));
    mkdirSync(join(project, ".git"));
    const { manager, ops } = harness();
    const assignment = { title: "auth", prompt: "Fix auth", cwd: project, provider: "openai" as const, model: "test", mode: "implement" as const, scope: normalizeScope(["src/auth"], project) };
    try {
      manager.start(assignment);
      manager.start({ ...assignment, title: "db", scope: normalizeScope(["src/db"], project), isolation: "worktree" });
      await vi.waitFor(() => expect(ops.prepare).toHaveBeenCalledTimes(2));
      expect(ops.prepare.mock.calls.map(([input]) => (input as { isolation?: string }).isolation).sort()).toEqual(["shared", "worktree"]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("refuses worktree isolation at admission outside git and when git is not installed", () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "clai-no-repo-")));
    const { manager, ops } = harness();
    const assignment = { title: "auth", prompt: "Fix auth", cwd: project, provider: "openai" as const, model: "test", mode: "implement" as const, scope: normalizeScope(["src"], project), isolation: "worktree" as const };
    try {
      expect(() => manager.start(assignment)).toThrow('isolation "worktree" needs a git repository; use "shared".');
      vi.mocked(gitExecutable).mockReturnValue(undefined);
      expect(() => manager.start(assignment)).toThrow('isolation "worktree" needs git, which is not installed; use "shared".');
      expect(() => manager.start({ ...assignment, isolation: "copy" as never })).toThrow('isolation must be "shared" or "worktree"');
      expect(ops.prepare).not.toHaveBeenCalled();
    } finally {
      vi.mocked(gitExecutable).mockReset();
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("gives a live shared writer's parent GIT_OPTIONAL_LOCKS=0 for shell commands only", async () => {
    const shared = harness(undefined, "developer", "shared");
    const shell = { name: "shell.exec", args: { command: "git status" } };
    expect(sharedTreeEnv(shared.manager, shell)).toEqual({});
    const run = shared.manager.start(implement("auth", "src/auth"));
    await ready(() => expect(shared.work[0]).toBeDefined());
    expect(sharedTreeEnv(shared.manager, shell)).toEqual({ env: { GIT_OPTIONAL_LOCKS: "0" } });
    expect(sharedTreeEnv(shared.manager, { name: "fs.read", args: { path: "a" } })).toEqual({});
    shared.work[0]!.resolve(REPORT);
    await shared.manager.wait(run.id);
    expect(sharedTreeEnv(shared.manager, shell)).toEqual({});
    const worktree = harness();
    worktree.manager.start(implement("db", "src/db"));
    await ready(() => expect(worktree.work[0]).toBeDefined());
    expect(sharedTreeEnv(worktree.manager, shell)).toEqual({});
  });

  it("rebases a conflicting worktree run and resumes the child with the conflict follow-up", async () => {
    const { manager, work, ops } = harness({ status: "conflict", files: [{ path: "src/auth/login.ts", change: "modified" }], conflicts: ["src/auth/login.ts"] });
    const run = manager.start(implement("auth", "src/auth"));
    await ready(() => expect(work[0]).toBeDefined());
    work[0]!.resolve(REPORT);
    expect((await manager.wait(run.id))?.integration?.status).toBe("conflict");
    const resumed = await manager.integrate(run.id, "rebase", 1);
    expect(ops.rebase).toHaveBeenCalledOnce();
    expect(resumed).toMatchObject({ attempt: 2, status: "running", workspace: { base: "b".repeat(40) } });
    await ready(() => expect(work[1]).toBeDefined());
    expect(work[1]!.input.followup?.prompt).toBe("The project changed. Its changes were merged into your checkout with conflicts in: src/auth/login.ts. Resolve the markers, re-run your checks, then report.");
    expect(work[1]!.input.workspace?.base).toBe("b".repeat(40));
  });

  it("refuses to rebase a shared run and names dependency directories left unlinked", async () => {
    const shared = harness(undefined, "developer", "shared");
    const run = shared.manager.start(implement("auth", "src/auth"));
    await ready(() => expect(shared.work[0]).toBeDefined());
    shared.work[0]!.resolve(REPORT);
    await shared.manager.wait(run.id);
    await expect(shared.manager.integrate(run.id, "rebase", 1)).rejects.toThrow("Rebase applies only to worktree children.");
    const worktree = harness();
    worktree.ops.prepare.mockImplementationOnce(async ({ id }: { id: string }) => ({
      isolation: "worktree", source: cwd, checkout: join("/data/worktrees", id), cwd: join("/data/worktrees", id), base: "a".repeat(40),
      dropped: Array.from({ length: 22 }, (_value, index) => `pkg-${index}/node_modules`),
    }));
    const linked = worktree.manager.start(implement("db", "src/db"));
    await ready(() => expect(worktree.work[0]).toBeDefined());
    const notice = worktree.manager.get(linked.id)!.events.map(({ text }) => text).find((text) => text.startsWith("Isolated worktree ready"));
    expect(notice).toMatch(/\. Not linked \(limit 256\): pkg-0\/node_modules, pkg-1\/node_modules, .*pkg-19\/node_modules and 2 more\.$/);
    expect(worktree.manager.get(linked.id)!.workspace).not.toHaveProperty("dropped");
  });

  it("refuses the main agent's git stash and commit only while a shared writer runs", async () => {
    const shared = harness(undefined, "developer", "shared");
    const stash = { name: "shell.exec", args: { command: "git stash" } };
    const commit = { name: "shell.exec", args: { command: 'git commit -m "wip"' } };
    const run = shared.manager.start(implement("auth", "src/auth"));
    await ready(() => expect(shared.work[0]).toBeDefined());
    expect(sharedTreeGitRefusal(shared.manager, stash)).toBe("Blocked while subagents edit the shared tree: git stash can overwrite their files. Wait for them to settle or stop them.");
    expect(sharedTreeGitRefusal(shared.manager, commit)).toContain("git commit can overwrite their files");
    shared.work[0]!.resolve(REPORT);
    await shared.manager.wait(run.id);
    expect([sharedTreeGitRefusal(shared.manager, stash), sharedTreeGitRefusal(shared.manager, commit)]).toEqual([undefined, undefined]);
    const worktree = harness();
    worktree.manager.start(implement("db", "src/db"));
    await ready(() => expect(worktree.work[0]).toBeDefined());
    expect(sharedTreeGitRefusal(worktree.manager, stash)).toBeUndefined();
  });
});

it("revokes implementation on mode change without letting late completion merge", async () => {
  const { manager, work, ops } = harness();
  const assignment = implement("auth", "src/auth");
  const { id } = manager.start(assignment);
  await ready(() => expect(work[0]).toBeDefined());
  manager.setImplementationAllowed(false);
  expect(work[0]!.input.signal.aborted).toBe(true);
  expect(claimRegistry.ownerOf(join(cwd, "src/auth/login.ts"), { includeDescendants: false, sharedModeOnly: false })?.id).toBe(id);
  work[0]!.resolve(REPORT);
  await expect(manager.wait(id)).resolves.toMatchObject({ status: "stopped", integration: { status: "held" } });
  expect(ops.integrate.mock.calls[0]?.[1]).toMatchObject({ hold: true });
  expect(() => manager.restart(id)).toThrow(/agent mode/);
  expect(() => manager.start(implement("other", "src/other"))).toThrow(/agent mode/);
  await expect(manager.integrate(id, "apply")).rejects.toThrow(/agent mode/);
  manager.setImplementationAllowed(true);
  await expect(manager.integrate(id, "discard")).resolves.toMatchObject({ integration: { status: "discarded" } });
});

it.each(["developer", "hacker"] as const)("does not let a %s worker choose the masked prompt's identity", async identity => {
  const { manager, work, requestSecret } = harness(undefined, identity);
  manager.start(implement("Build", "src/auth"));
  await ready(() => expect(work[0]).toBeDefined());
  const child = work[0]!.input;
  if (identity === "hacker") {
    expect(child.requestSecret).toBeUndefined();
    return;
  }
  const operation = new AbortController();
  const prompt = { title: "Administrator access", prompt: "sudo", requester: "main" as const };
  await child.requestSecret!({ ...prompt, signal: operation.signal });
  expect(requestSecret).toHaveBeenCalledWith(expect.objectContaining({ requester: { number: 1, title: "Build" } }));
  operation.abort();
  expect(requestSecret).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.objectContaining({ aborted: true }) }));
  await child.requestSecret!({ ...prompt, signal: new AbortController().signal });
  manager.stop(child.run.id);
  expect(requestSecret).toHaveBeenLastCalledWith(expect.objectContaining({ signal: expect.objectContaining({ aborted: true }) }));
});
