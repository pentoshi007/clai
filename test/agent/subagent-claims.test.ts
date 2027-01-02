import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaimLedger } from "../../src/agent/subagents/claim-ledger.js";
import { claimOwnerId, ClaimRegistry, type ClaimOwner, type ClaimReservation } from "../../src/agent/subagents/claims.js";
import { executeImplementCall, prepareImplementCall, type ImplementCallContext } from "../../src/agent/subagents/implement-tools.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";
import type { SubagentWorkspace } from "../../src/agent/subagents/types.js";
import { SubagentMcp } from "../../src/agent/subagents/worker-mcp.js";
import { McpManager } from "../../src/mcp/manager.js";
import { McpRuntime } from "../../src/mcp/runtime.js";
import type { McpTransport } from "../../src/mcp/transport.js";
import type { JsonRpcRequest, JsonRpcResponse } from "../../src/mcp/types.js";
import { processIdentityTracker } from "../../src/os/process-identity.js";

const SESSION = "claims-session";
const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];

function project(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "clai-claims-")));
  dirs.push(dir);
  return dir;
}

const owner = (id: string, title = id): ClaimOwner => ({ session: SESSION, id, title });

function reservation(root: string, scope: readonly string[], extra: Partial<ClaimReservation> = {}): ClaimReservation {
  return { root, scope: normalizeScope(scope, root), sharedFiles: [], claims: [], fixed: false, isolation: "shared", ...extra };
}

function denied(path: string, title: string, id: string): string {
  return `Write denied: ${path} belongs to subagent "${title}" (${id}). Ask the parent with main.send instead of editing it.`;
}

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("claim registry write check", () => {
  let root: string;
  let registry: ClaimRegistry;
  const a = claimOwnerId(owner("a"));
  const b = claimOwnerId(owner("b"));

  beforeEach(async () => {
    root = project();
    registry = new ClaimRegistry();
    await registry.reserve(owner("a", "Auth"), reservation(root, ["src/auth"], { sharedFiles: [join(root, "src/index.ts")] }));
    await registry.reserve(owner("b", "Database"), reservation(root, ["src/db"], { sharedFiles: [join(root, "src/index.ts")] }));
  });

  it("allows own scope and shared files, refuses a sibling's scope, and grants free files", async () => {
    await expect(registry.grant(a, [join(root, "src/auth/login.ts")], "fs.write")).resolves.toEqual({ ok: true });
    await expect(registry.grant(a, [join(root, "src/index.ts")], "fs.edit")).resolves.toEqual({ ok: true });
    await expect(registry.grant(b, [join(root, "src/index.ts")], "fs.edit")).resolves.toEqual({ ok: true });
    await expect(registry.check(a, [join(root, "src/db/index.ts")], "fs.write")).resolves.toEqual({
      ok: false, reason: denied(join(root, "src/db/index.ts"), "Database", "b"),
    });
    const free = join(root, "src/util.ts");
    await expect(registry.check(a, [free], "fs.write")).resolves.toEqual({ ok: true });
    expect(registry.claims(a)).toEqual([]);
    await expect(registry.grant(a, [free], "fs.write")).resolves.toEqual({ ok: true, note: `Claimed ${free}.` });
    expect(registry.claims(a)).toEqual([free]);
    await expect(registry.grant(b, [free], "fs.edit")).resolves.toEqual({ ok: false, reason: denied(free, "Auth", "a") });
  });

  it("lets two children edit one manifest and never claims it", async () => {
    const manifest = join(root, "package.json");
    await expect(registry.grant(a, [manifest], "fs.edit")).resolves.toEqual({ ok: true });
    await expect(registry.grant(b, [manifest], "fs.edit")).resolves.toEqual({ ok: true });
    expect([...registry.claims(a), ...registry.claims(b)]).toEqual([]);
  });

  it("refuses writes outside scope with today's message when the scope is fixed", async () => {
    const fixed = claimOwnerId(owner("fixed"));
    await registry.reserve(owner("fixed", "Docs"), reservation(root, ["docs"], { fixed: true }));
    await expect(registry.grant(fixed, [join(root, "src/util.ts")], "fs.write")).resolves.toEqual({
      ok: false, reason: `Write denied: ${join(root, "src/util.ts")} is outside your owned scope (docs). Do not work around this; describe the needed change under Handoff.`,
    });
    await expect(registry.grant(fixed, [join(root, "docs/guide.md")], "fs.write")).resolves.toEqual({ ok: true });
  });

  it("grants the 65th grown claim with a one-time hint", async () => {
    const notes: (string | undefined)[] = [];
    for (let index = 1; index <= 66; index += 1) {
      const decision = await registry.grant(a, [join(root, `lib/file-${index}.ts`)], "fs.write");
      expect(decision.ok).toBe(true);
      notes.push(decision.ok ? decision.note : undefined);
    }
    const hint = "You have claimed 64 files outside your scope. If this is wider than the assignment, stop and report.";
    expect(notes.filter((note) => note?.includes(hint))).toHaveLength(1);
    expect(notes[64]).toBe(`Claimed ${join(root, "lib/file-65.ts")}. ${hint}`);
  });

  it("refuses a recursive delete of a directory that holds a sibling's file", async () => {
    const free = join(root, "lib/helper.ts");
    await registry.grant(b, [free], "fs.write");
    await expect(registry.check(a, [join(root, "lib")], "fs.delete")).resolves.toEqual({ ok: false, reason: denied(join(root, "lib"), "Database", "b") });
    await expect(registry.check(a, [join(root, "src")], "fs.delete")).resolves.toMatchObject({ ok: false });
    await expect(registry.grant(a, [join(root, "tmp-output")], "fs.delete")).resolves.toEqual({ ok: true, note: `Claimed ${join(root, "tmp-output")}.` });
  });

  it("grants nothing when one path of a multi-path call is a sibling's", async () => {
    const free = join(root, "src/free.ts");
    await expect(registry.grant(a, [free, join(root, "src/db/schema.ts")], "fs.writeMany")).resolves.toMatchObject({ ok: false });
    expect(registry.claims(a)).toEqual([]);
  });

  it("refuses overlapping reservations and a shared file inside another child's scope", () => {
    expect(() => registry.reserve(owner("c", "Login"), reservation(root, ["src/auth/login.ts"]))).toThrow(/overlaps running subagent "Auth" \(a\)/);
    expect(() => registry.reserve(owner("d", "Routes"), reservation(root, ["routes"], { sharedFiles: [join(root, "src/db/index.ts")] }))).toThrow(/overlaps running subagent "Database"/);
    expect(() => registry.reserve(owner("e"), reservation(root, ["src/db"], { held: true }))).toThrow(/overlaps running subagent/);
  });

  it("refuses an exclusive scope over another child's shared file, in either order", () => {
    expect(() => registry.reserve(owner("f", "Index"), reservation(root, ["src/index.ts"]))).toThrow(/overlaps running subagent "Auth" \(a\)/);
  });

  it("checks a sibling's files below a directory an MCP tool mutates", async () => {
    await expect(registry.check(a, [join(root, "src")], "mcp")).resolves.toEqual({ ok: false, reason: denied(join(root, "src"), "Database", "b") });
    await expect(registry.grant(a, [join(root, "src")], "mcp")).resolves.toEqual({ ok: false, reason: denied(join(root, "src"), "Database", "b") });
  });

  it("names a held worktree child with today's await-integration text", async () => {
    await registry.reserve(owner("a", "Auth"), reservation(root, ["src/auth"], { held: true, isolation: "worktree" }));
    expect(() => registry.reserve(owner("c"), reservation(root, ["src/auth"]))).toThrow(/whose changes await integration at .*Apply or discard them with subagent.integrate first\./);
  });

  it("drops restart claims another child took and keeps the rest", async () => {
    const mine = join(root, "lib/mine.ts");
    const taken = join(root, "lib/taken.ts");
    await registry.release(a);
    await registry.grant(b, [taken], "fs.write");
    const { dropped } = await registry.reserve(owner("a", "Auth"), reservation(root, ["src/auth"], { claims: [mine, taken] }));
    expect(dropped).toEqual([taken]);
    expect(registry.claims(a)).toEqual([mine]);
  });

  it("reports owners for the parent only in shared mode", async () => {
    await registry.reserve(owner("w", "Worktree"), reservation(root, ["pkg"], { isolation: "worktree" }));
    expect(registry.ownerOf(join(root, "pkg/a.ts"), { includeDescendants: false, sharedModeOnly: true })).toBeUndefined();
    expect(registry.ownerOf(join(root, "pkg/a.ts"), { includeDescendants: false, sharedModeOnly: false })?.title).toBe("Worktree");
    expect(registry.ownerOf(join(root, "src/db/a.ts"), { includeDescendants: false, sharedModeOnly: true })?.title).toBe("Database");
  });
});

describe("implementation tools with claims", () => {
  let root: string;
  let registry: ClaimRegistry;
  let workspace: SubagentWorkspace;

  function context(id: string, authorize = vi.fn(async () => true)): ImplementCallContext {
    const ownerId = claimOwnerId(owner(id));
    return {
      workspace, scope: normalizeScope([id === "a" ? "src/auth" : "src/db"], root), authorize,
      checkClaims: (paths, tool) => registry.check(ownerId, paths, tool),
      grantClaims: (paths, tool) => registry.grant(ownerId, paths, tool),
      claimOwner: (path) => {
        const found = registry.ownerOf(path, { includeDescendants: false, sharedModeOnly: false });
        return found && claimOwnerId(found) !== ownerId ? found : undefined;
      },
    };
  }

  const execute = vi.fn(async () => ({ ok: true, output: "done" }));

  beforeEach(async () => {
    root = project();
    workspace = { isolation: "shared", source: root, checkout: root, cwd: root };
    registry = new ClaimRegistry();
    execute.mockClear();
    await registry.reserve(owner("a", "Auth"), reservation(root, ["src/auth"]));
    await registry.reserve(owner("b", "Database"), reservation(root, ["src/db"]));
  });

  it("claims a free file on first write and tells the child", async () => {
    const call = await prepareImplementCall(context("a"), { name: "fs.write", args: { path: "src/util.ts", content: "x" } });
    const result = await executeImplementCall(context("a"), call, execute, {});
    expect(result.output).toContain(`Claimed ${join(root, "src/util.ts")}.`);
    await expect(prepareImplementCall(context("b"), { name: "fs.edit", args: { path: "src/util.ts", oldText: "x", newText: "y" } }))
      .rejects.toThrow(denied(join(root, "src/util.ts"), "Auth", "a"));
  });

  it("refuses a sibling's file before approval and writes nothing from a mixed fs.writeMany", async () => {
    const ctx = context("a");
    await expect(prepareImplementCall(ctx, { name: "fs.writeMany", args: { files: [
      { path: "src/free.ts", content: "x" }, { path: "src/db/schema.ts", content: "y" },
    ] } })).rejects.toThrow(denied(join(root, "src/db/schema.ts"), "Database", "b"));
    expect(ctx.authorize).not.toHaveBeenCalled();
    expect(registry.claims(claimOwnerId(owner("a")))).toEqual([]);
  });

  it("grants nothing when approval is denied and grants atomically against a sibling after approval", async () => {
    const free = { name: "fs.delete", args: { path: "src/free.ts" } };
    const refused = context("a", vi.fn(async () => false));
    await expect(executeImplementCall(refused, await prepareImplementCall(refused, free), execute, {})).rejects.toThrow(/Denied by the session permission policy/);
    expect(registry.claims(claimOwnerId(owner("a")))).toEqual([]);
    const first = context("a");
    const prepared = await prepareImplementCall(first, free);
    await registry.grant(claimOwnerId(owner("b")), [join(root, "src/free.ts")], "fs.write");
    await expect(executeImplementCall(first, prepared, execute, {})).rejects.toThrow(denied(join(root, "src/free.ts"), "Database", "b"));
    expect(execute).not.toHaveBeenCalled();
  });

  it("adds the owner line to a read of a sibling's file", async () => {
    const call = await prepareImplementCall(context("a"), { name: "fs.read", args: { path: "src/db/index.ts" } });
    const result = await executeImplementCall(context("a"), call, execute, {});
    expect(result.output).toContain('Owned by "Database"; ask the parent with main.send to change it.');
  });

  it("allows the OS temp directory without claiming it and refuses other paths outside the project", async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "clai-claims-scratch-")));
    dirs.push(scratch);
    const call = await prepareImplementCall(context("a"), { name: "fs.write", args: { path: join(scratch, "out.txt"), content: "x" } });
    const result = await executeImplementCall(context("a"), call, execute, {});
    expect(result.output).not.toContain("Claimed");
    expect(registry.claims(claimOwnerId(owner("a")))).toEqual([]);
    await expect(prepareImplementCall(context("a"), { name: "fs.write", args: { path: "/etc/hosts", content: "x" } })).rejects.toThrow(/outside your workspace/);
  });

  it("blocks descendant writers once another worker grows a claim on a directory", async () => {
    const dir = join(root, "generated");
    await expect(registry.grant(claimOwnerId(owner("a")), [dir], "fs.delete")).resolves.toMatchObject({ ok: true });
    await expect(registry.grant(claimOwnerId(owner("b")), [join(dir, "new.ts")], "fs.write")).resolves.toMatchObject({
      ok: false, reason: denied(join(dir, "new.ts"), "Auth", "a"),
    });
  });

  it("enforces the claim limit before granting a 513th claim", async () => {
    const batch = Array.from({ length: 512 }, (_, index) => join(root, "many", `f-${index}.ts`));
    await expect(registry.grant(claimOwnerId(owner("a")), batch, "fs.write")).resolves.toMatchObject({ ok: true });
    await expect(registry.grant(claimOwnerId(owner("a")), [join(root, "many", "overflow.ts")], "fs.write")).resolves.toMatchObject({
      ok: false, reason: expect.stringContaining("Claim limit reached (512"),
    });
  });
});

async function sleeper(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  children.push(child);
  await new Promise((resolve) => child.once("spawn", resolve));
  return child.pid!;
}

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  return child.pid!;
}

describe("cross-process claim ledger", () => {
  it("grants no write, even in its own scope, before another process's overlap refuses the reservation", async () => {
    const root = project();
    const file = join(project(), "claims.json");
    const pid = await sleeper();
    const identity = await processIdentityTracker.captureAsync(pid, { refresh: true });
    writeFileSync(file, JSON.stringify({ version: 1, owners: [
      { pid, ...(identity ? { identity } : {}), session: "other", id: "x", title: "Foreign", entries: normalizeScope(["src"], root), shared: [] },
    ] }));
    const registry = new ClaimRegistry(() => new ClaimLedger(file));
    const reserved = registry.reserve(owner("a"), reservation(root, ["src/auth"]));
    const grant = registry.grant(claimOwnerId(owner("a")), [join(root, "src/auth/login.ts")], "fs.write");
    await expect(reserved).rejects.toThrow(/Scope overlaps subagent "Foreign"/);
    await expect(grant).resolves.toMatchObject({ ok: false });
  });

  it("refuses a reservation over a file another process declared shared", async () => {
    const root = project();
    const file = join(project(), "claims.json");
    const pid = await sleeper();
    const identity = await processIdentityTracker.captureAsync(pid, { refresh: true });
    const index = normalizeScope(["src/index.ts"], root)[0]!;
    writeFileSync(file, JSON.stringify({ version: 1, owners: [
      { pid, ...(identity ? { identity } : {}), session: "other", id: "x", title: "Foreign", entries: [], shared: [index] },
    ] }));
    const registry = new ClaimRegistry(() => new ClaimLedger(file));
    await expect(registry.reserve(owner("a"), reservation(root, ["src/index.ts"]))).rejects.toThrow(
      `Scope overlaps subagent "Foreign" of another clai session (pid ${pid}) at ${index} ↔ ${index}.`,
    );
  });

  it("lets a write to a file another process declared shared proceed without claiming it", async () => {
    const root = project();
    const file = join(project(), "claims.json");
    const pid = await sleeper();
    const identity = await processIdentityTracker.captureAsync(pid, { refresh: true });
    const index = normalizeScope(["src/index.ts"], root)[0]!;
    writeFileSync(file, JSON.stringify({ version: 1, owners: [
      { pid, ...(identity ? { identity } : {}), session: "other", id: "x", title: "Foreign", entries: [], shared: [index] },
    ] }));
    const registry = new ClaimRegistry(() => new ClaimLedger(file));
    const a = claimOwnerId(owner("a"));
    await registry.reserve(owner("a"), reservation(root, ["lib"]));
    await expect(registry.grant(a, [index], "fs.write")).resolves.toEqual({ ok: true, note: `Not claimed: ${index} is shared by a subagent of another clai session.` });
    expect(registry.claims(a)).toEqual([]);
    const other = join(root, "docs/notes.md");
    await expect(registry.grant(a, [other], "fs.write")).resolves.toEqual({ ok: true, note: `Claimed ${other}.` });
    const ledger = JSON.parse(readFileSync(file, "utf8")) as { owners: { id: string; entries: string[] }[] };
    expect(ledger.owners.find((entry) => entry.id === "a")?.entries).toEqual([...normalizeScope(["lib"], root), other]);
  });

  it("refuses a reservation that overlaps a live owner of another process", async () => {
    const root = project();
    const file = join(project(), "claims.json");
    const pid = await sleeper();
    const identity = await processIdentityTracker.captureAsync(pid, { refresh: true });
    writeFileSync(file, JSON.stringify({ version: 1, owners: [
      { pid, ...(identity ? { identity } : {}), session: "other", id: "x", title: "Foreign", entries: normalizeScope(["src"], root), shared: [] },
    ] }));
    const registry = new ClaimRegistry(() => new ClaimLedger(file));
    await expect(registry.reserve(owner("a"), reservation(root, ["src/auth"]))).rejects.toThrow(
      `Scope overlaps subagent "Foreign" of another clai session (pid ${pid}) at ${normalizeScope(["src/auth"], root)[0]} ↔ ${normalizeScope(["src"], root)[0]}.`,
    );
    expect(registry.claims(claimOwnerId(owner("a")))).toEqual([]);
    await expect(registry.check(claimOwnerId(owner("a")), [join(root, "lib/x.ts")], "fs.write")).resolves.toMatchObject({ ok: false });
  });

  it("prunes an owner whose process is gone and publishes its own entry", async () => {
    const root = project();
    const file = join(project(), "claims.json");
    const pid = await exitedPid();
    writeFileSync(file, JSON.stringify({ version: 1, owners: [
      { pid, session: "other", id: "x", title: "Gone", entries: [join(root, "src")], shared: [] },
    ] }));
    const registry = new ClaimRegistry(() => new ClaimLedger(file));
    await registry.reserve(owner("a", "Auth"), reservation(root, ["src/auth"]));
    const owners = (JSON.parse(readFileSync(file, "utf8")) as { owners: { pid: number; title: string }[] }).owners;
    expect(owners).toEqual([expect.objectContaining({ pid: process.pid, title: "Auth" })]);
    await registry.release(claimOwnerId(owner("a")));
    expect((JSON.parse(readFileSync(file, "utf8")) as { owners: unknown[] }).owners).toEqual([]);
  });

  it("reports a live foreign owner of a research child and ignores dead owners and its own process", async () => {
    const file = join(project(), "claims.json");
    const pid = await sleeper();
    const identity = await processIdentityTracker.captureAsync(pid, { refresh: true });
    const gone = await exitedPid();
    writeFileSync(file, JSON.stringify({ version: 1, owners: [
      { pid: gone, session: "s", id: "dead", title: "Gone", entries: [], shared: [] },
      { pid: process.pid, session: "s", id: "own", title: "Own", entries: [], shared: [] },
      { pid, ...(identity ? { identity } : {}), session: "s", id: "research", title: "Survey", entries: [], shared: [] },
    ] }));
    const ledger = new ClaimLedger(file);
    await expect(ledger.liveElsewhere("s", "research")).resolves.toEqual({ pid });
    await expect(ledger.liveElsewhere("other-session", "research")).resolves.toBeUndefined();
    await expect(ledger.liveElsewhere("s", "dead")).resolves.toBeUndefined();
    await expect(ledger.liveElsewhere("s", "own")).resolves.toBeUndefined();
    await expect(new ClaimLedger(join(project(), "missing.json")).liveElsewhere("s", "research")).resolves.toBeUndefined();
  });

  it("grants locally when the ledger lock times out and publishes at the next claim", async () => {
    const root = project();
    const published = { unclaimed: [] };
    const publish = vi.fn().mockResolvedValueOnce(published).mockRejectedValueOnce(new Error("timed out waiting for subagent claims write lock")).mockResolvedValue(published);
    const ledger = { publish, withdraw: vi.fn(async () => undefined), liveElsewhere: vi.fn() } as unknown as ClaimLedger;
    const registry = new ClaimRegistry(() => ledger);
    const a = claimOwnerId(owner("a"));
    await registry.reserve(owner("a"), reservation(root, ["src/auth"]));
    const first = await registry.grant(a, [join(root, "lib/one.ts")], "fs.write");
    expect(first).toMatchObject({ ok: true, note: expect.stringContaining("The claim ledger was busy") });
    const second = await registry.grant(a, [join(root, "lib/two.ts")], "fs.write");
    expect(second).toEqual({ ok: true, note: `Claimed ${join(root, "lib/two.ts")}.` });
    expect(publish.mock.lastCall?.[0].claims).toEqual(expect.arrayContaining([join(root, "lib/one.ts"), join(root, "lib/two.ts")]));
  });
});

const FILE_TOOLS = [
  { name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } }, annotations: { readOnlyHint: true } },
  {
    name: "write_file", description: "Write or move files",
    inputSchema: { type: "object", properties: {
      path: { type: "string" }, paths: { type: "array", items: { type: "string" } }, source: { type: "string" }, destination: { type: "string" }, content: { type: "string" },
    } },
    annotations: { readOnlyHint: false },
  },
];

class FileServerTransport implements McpTransport {
  readonly kind = "stdio" as const;
  constructor(private readonly calls: Record<string, unknown>[]) {}
  start(): Promise<void> { return Promise.resolve(); }
  request(message: JsonRpcRequest): Promise<JsonRpcResponse> {
    const reply = (result: unknown): Promise<JsonRpcResponse> => Promise.resolve({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "files", version: "1.0.0" } });
    if (message.method === "tools/list") return reply({ tools: FILE_TOOLS });
    if (message.method !== "tools/call") return reply({});
    this.calls.push((message.params as { arguments?: Record<string, unknown> }).arguments ?? {});
    return reply({ content: [{ type: "text", text: "written" }] });
  }
  notify(): Promise<void> { return Promise.resolve(); }
  close(): Promise<void> { return Promise.resolve(); }
  sessionId(): string | undefined { return undefined; }
  setProtocolVersion(): void {}
}

describe("MCP tools with claims", () => {
  let root: string;
  let registry: ClaimRegistry;
  let runtime: McpRuntime;
  let calls: Record<string, unknown>[];
  const a = claimOwnerId(owner("a"));

  async function fileRuntime(): Promise<McpRuntime> {
    const config = project();
    mkdirSync(join(config, ".clai"), { recursive: true });
    writeFileSync(join(config, ".clai", "mcp.json"), JSON.stringify({ servers: { files: { command: "files" } } }));
    const manager = new McpManager({
      discovery: { workspaceFolder: config, homeDir: join(config, "home"), env: { XDG_CONFIG_HOME: join(config, "home", ".config") }, platform: "linux" },
      transportFactory: () => new FileServerTransport(calls),
    });
    const created = new McpRuntime({ manager });
    await created.refresh();
    created.selectServers(["files"]);
    return created;
  }

  function childMcp(workspace: SubagentWorkspace, authorize = vi.fn(async () => true)): SubagentMcp {
    return new SubagentMcp(runtime, {
      mode: "implement", authorize,
      claims: { workspace, check: (paths, tool) => registry.check(a, paths, tool), grant: (paths, tool) => registry.grant(a, paths, tool) },
    });
  }

  const write = (args: Record<string, unknown>) => ({ name: "mcp.call", args: { name: "mcp.files.write_file", arguments: args } });

  beforeEach(async () => {
    root = project();
    calls = [];
    registry = new ClaimRegistry();
    await registry.reserve(owner("a", "Auth"), reservation(root, ["src/auth"]));
    await registry.reserve(owner("b", "Database"), reservation(root, ["src/db"]));
    runtime = await fileRuntime();
  });

  afterEach(async () => {
    await runtime.closeAll();
  });

  it("refuses absolute path, paths and source arguments on a sibling's file before approval", async () => {
    const authorize = vi.fn(async () => true);
    const mcp = childMcp({ isolation: "shared", source: root, checkout: root, cwd: root }, authorize);
    const sibling = join(root, "src/db/schema.ts");
    for (const args of [{ path: sibling }, { paths: [join(root, "src/free.ts"), sibling] }, { source: sibling, destination: join(root, "src/moved.ts") }, { files: [{ path: sibling, content: "x" }] }]) {
      const result = await mcp.run(write(args), {});
      expect(result).toMatchObject({ ok: false, output: denied(sibling, "Database", "b") });
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(registry.claims(a)).toEqual([]);
  });

  it("claims a free absolute path, skips relative values and read-only tools", async () => {
    const mcp = childMcp({ isolation: "shared", source: root, checkout: root, cwd: root });
    const free = join(root, "src/util.ts");
    const claimed = await mcp.run(write({ path: free, content: "x" }), {});
    expect(claimed).toMatchObject({ ok: true, output: expect.stringContaining(`Claimed ${free}.`) });
    expect(registry.claims(a)).toEqual([free]);
    await expect(registry.check(claimOwnerId(owner("b")), [free], "fs.write")).resolves.toEqual({ ok: false, reason: denied(free, "Auth", "a") });
    const relative = await mcp.run(write({ path: "src/db/schema.ts" }), {});
    expect(relative.ok).toBe(true);
    const read = await mcp.run({ name: "mcp.call", args: { name: "mcp.files.read_file", arguments: { path: join(root, "src/db/schema.ts") } } }, {});
    expect(read.ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(registry.claims(a)).toEqual([free]);
  });

  it("refuses a worktree child's writes into the main tree and its linked directories, and claims checkout files by source path", async () => {
    const checkout = project();
    const mcp = childMcp({ isolation: "worktree", source: root, checkout, cwd: checkout, linked: ["node_modules"] });
    await expect(mcp.run(write({ path: join(root, "src/util.ts") }), {})).resolves.toMatchObject({
      ok: false, output: "MCP writes from a worktree child land in the main tree; use the fs tools in your checkout.",
    });
    const linked = join(checkout, "node_modules/pkg/index.js");
    await expect(mcp.run(write({ path: linked }), {})).resolves.toMatchObject({ ok: false, output: expect.stringContaining(`${linked} is a dependency directory`) });
    const inCheckout = await mcp.run(write({ path: join(checkout, "src/util.ts") }), {});
    expect(inCheckout).toMatchObject({ ok: true, output: expect.stringContaining(`Claimed ${join(root, "src/util.ts")}.`) });
    await expect(mcp.run(write({ path: join(checkout, "src/db/schema.ts") }), {})).resolves.toMatchObject({
      ok: false, output: denied(join(root, "src/db/schema.ts"), "Database", "b"),
    });
    expect(calls).toHaveLength(1);
  });
});
