import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HackerScopeGuard } from "../../src/agent/subagents/hacker-scope-guard.js";
import { EngagementPolicyEngine } from "../../src/safety/engagement-policy.js";
import { buildFileChange } from "../../src/tools/file-diff.js";
import type { EngagementScope } from "../../src/store/scope.js";
import type { HackerSubagentRole } from "../../src/agent/subagents/hacker-types.js";

const dirs: string[] = [];

function fixture(role: HackerSubagentRole, scope?: EngagementScope, engine?: EngagementPolicyEngine, windowsShell?: boolean) {
  const targetDir = mkdtempSync(join(tmpdir(), "clai-scope-"));
  dirs.push(targetDir);
  const runDir = join(targetDir, ".clai-orchestration", "runs", "child-1");
  const sharedDir = join(targetDir, "shared");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(sharedDir, { recursive: true });
  mkdirSync(join(targetDir, "surfaces"), { recursive: true });
  mkdirSync(join(targetDir, "submission", "F-01-login"), { recursive: true });
  const guard = new HackerScopeGuard({
    role, targetDir, runDir, sharedDir, ownedSurfaceIds: ["S-001"], parentFindingIds: ["F-01"],
    sessionId: "sess-1", loadScope: async () => scope, engine, windowsShell,
  });
  return { targetDir, runDir, sharedDir, guard };
}

const activeScope: EngagementScope = { authorizedTargets: ["api.example.test"], excludedTargets: ["excluded.example.test"] };

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("hacker scope guard", () => {
  it("meters one engagement rate across guards that share the session engine", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    const engine = new EngagementPolicyEngine();
    const rated = { ...activeScope, maxRate: 2 };
    const [first, second] = [fixture("hacker_tester", rated, engine), fixture("hacker_tester", rated, engine)];
    const probe = { name: "shell.exec", args: { command: "curl https://api.example.test/v1/users" } };
    const notes: string[] = [];
    const signal = new AbortController().signal;
    const calls = [first.guard, second.guard, first.guard].map((guard) => guard.authorize(probe, signal, (note) => notes.push(note)));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(499);
    expect(notes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    for (const release of await Promise.all(calls)) release();
    expect(notes).toEqual(["Waited 0.5 s for the engagement rate limit (2/s)."]);
    await expect(second.guard.authorize({ name: "shell.exec", args: { command: "curl https://excluded.example.test/" } }, signal)).rejects.toThrow(/explicitly excluded/);
  });

  it("bounds an engagement wait by the tool timeout and ends it on abort", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    const engine = new EngagementPolicyEngine();
    const { guard } = fixture("hacker_tester", { ...activeScope, maxConcurrency: 1 }, engine);
    const held = await guard.authorize({ name: "shell.exec", args: { command: "curl https://api.example.test/" } });
    const slow = guard.authorize({ name: "shell.exec", args: { command: "curl https://api.example.test/", timeoutMs: 1000 } }, new AbortController().signal);
    const refused = expect(slow).rejects.toThrow("Not run: the engagement concurrency limit (1 at once) did not free within the tool timeout (1 s).");
    await vi.advanceTimersByTimeAsync(1000);
    await refused;
    const controller = new AbortController();
    const paused = guard.authorize({ name: "shell.exec", args: { command: "curl https://api.example.test/" } }, controller.signal);
    controller.abort(new Error("paused"));
    await expect(paused).rejects.toThrow("paused");
    held();
    const next = await guard.authorize({ name: "shell.exec", args: { command: "curl https://api.example.test/" } }, new AbortController().signal);
    next();
  });

  it("refuses at once a command that needs more concurrent targets than the engagement allows", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z") });
    const engine = new EngagementPolicyEngine();
    const { guard } = fixture("hacker_tester", { authorizedTargets: ["api.example.test", "www.example.test"], maxConcurrency: 1 }, engine);
    let outcome: string | undefined;
    guard.authorize({ name: "shell.exec", args: { command: "curl https://api.example.test/a https://www.example.test/b" } })
      .then(() => { outcome = "granted"; }, (error: Error) => { outcome = error.message; });
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe("Not run: this command reaches 2 targets at once, but the engagement concurrency limit (1 at once) allows fewer. Split it into smaller commands.");
    const single = await guard.authorize({ name: "shell.exec", args: { command: "curl https://api.example.test/a" } });
    single();
  });

  it("blocks out-of-scope and excluded hosts when the engagement scope is active", async () => {
    const { guard } = fixture("hacker_tester", activeScope);
    await expect(guard.authorize({ name: "shell.exec", args: { command: "curl https://api.example.test/v1/users" } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "shell.exec", args: { command: "curl https://other.example.test/" } })).rejects.toThrow(/OUT_OF_SCOPE/);
    await expect(guard.authorize({ name: "shell.exec", args: { command: "curl https://excluded.example.test/" } })).rejects.toThrow(/explicitly excluded/);
    await expect(guard.authorize({ name: "web.fetch", args: { url: "https://excluded.example.test/" } })).rejects.toThrow(/explicitly excluded/);
    await expect(guard.authorize({ name: "web.fetch", args: { url: "https://other.example.test/" } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "web.fetch", args: { url: "https://api.example.test/" } })).resolves.toBeTypeOf("function");
  });

  it("preserves CLAI semantics when no scope rules are configured", async () => {
    const { guard } = fixture("hacker_tester", undefined);
    await expect(guard.authorize({ name: "shell.exec", args: { command: "curl https://anything.example.test/" } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "web.fetch", args: { url: "https://anything.example.test/" } })).resolves.toBeTypeOf("function");
  });

  it("allows the reviewer to contact in-scope targets and public docs while blocking excluded and out-of-scope hosts", async () => {
    const { guard } = fixture("hacker_reviewer", activeScope);
    await expect(guard.authorize({ name: "shell.exec", args: { command: "curl https://api.example.test/" } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "shell.exec", args: { command: "curl https://other.example.test/" } })).rejects.toThrow(/OUT_OF_SCOPE/);
    await expect(guard.authorize({ name: "shell.exec", args: { command: "curl https://excluded.example.test/" } })).rejects.toThrow(/explicitly excluded/);
    await expect(guard.authorize({ name: "shell.exec", args: { command: "python3 analyze.py" } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "web.fetch", args: { url: "https://api.example.test/" } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "web.fetch", args: { url: "https://docs.example.org/advisory" } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "web.fetch", args: { url: "https://excluded.example.test/" } })).rejects.toThrow(/explicitly excluded/);
    await expect(guard.authorize({ name: "mcp.call", args: { name: "proxy.search", arguments: {} } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "mcp.call", args: { name: "proxy.replay", arguments: { url: "https://api.example.test/" } } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "mcp.call", args: { name: "docs.fetch", arguments: { url: "https://docs.example.org/advisory" } } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "mcp.call", args: { name: "proxy.replay", arguments: { url: "https://excluded.example.test/" } } })).rejects.toThrow(/explicitly excluded/);
  });

  it("enforces role-specific write containment and blocks canonical files", async () => {
    const tester = fixture("hacker_tester");
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.targetDir, "surfaces", "S-001-login.md") } })).resolves.toBeTypeOf("function");
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.targetDir, "surfaces", "S-002-admin.md") } })).rejects.toThrow(/Write denied/);
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.targetDir, "ledger.md") } })).rejects.toThrow(/Write denied/);
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.runDir, "notes.md") } })).resolves.toBeTypeOf("function");
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.sharedDir, "login.sh") } })).resolves.toBeTypeOf("function");
    const reviewer = fixture("hacker_reviewer");
    await expect(reviewer.guard.authorize({ name: "fs.write", args: { path: join(reviewer.runDir, "review-round-1.md") } })).resolves.toBeTypeOf("function");
    await expect(reviewer.guard.authorize({ name: "fs.write", args: { path: join(reviewer.sharedDir, "x.md") } })).rejects.toThrow(/Write denied/);
    const reporter = fixture("hacker_reporter");
    await expect(reporter.guard.authorize({ name: "fs.write", args: { path: join(reporter.targetDir, "submission", "F-01-login", "report.md") } })).resolves.toBeTypeOf("function");
    await expect(reporter.guard.authorize({ name: "fs.write", args: { path: join(reporter.targetDir, "submission", "F-02-other", "report.md") } })).rejects.toThrow(/Write denied/);
    await expect(reporter.guard.authorize({ name: "fs.write", args: { path: join(reporter.targetDir, "findings", "F-01.md") } })).rejects.toThrow(/Write denied/);
  });

  it("protects sibling and parent output even through a terminal, a move, or a dynamic destination", async () => {
    const { guard, runDir, targetDir } = fixture("hacker_reviewer");
    for (const command of ['echo hello > "$dest"', 'echo hi > ../other/notes', 'mv ../../../ledger.md local', 'echo hi > meta.json']) {
      await expect(guard.authorize({ name: "shell.exec", args: { command, cwd: runDir } })).rejects.toThrow(/Write denied/);
    }
    await expect(guard.authorize({ name: "terminal.start", args: { command: "echo hi > settings", cwd: targetDir } })).rejects.toThrow(/Write denied/);
    await expect(guard.authorize({ name: "fs.writeMany", args: { files: [{ path: join(runDir, "ok") }, { path: join(targetDir, "ledger.md") }] } })).rejects.toThrow(/Write denied/);
  });

  it("rejects symlink escapes outside the target root", async () => {
    const { guard, runDir } = fixture("hacker_tester");
    const outside = mkdtempSync(join(tmpdir(), "clai-outside-"));
    dirs.push(outside);
    symlinkSync(outside, join(runDir, "escape"));
    await expect(guard.authorize({ name: "fs.write", args: { path: join(runDir, "escape", "pwned.txt") } })).rejects.toThrow(/Write denied/);
  });

  it("evaluates URLs inside mcp.call arguments", async () => {
    const { guard } = fixture("hacker_tester", activeScope);
    await expect(guard.authorize({ name: "mcp.call", args: { name: "proxy.replay", arguments: { url: "https://other.example.test/" } } })).rejects.toThrow(/OUT_OF_SCOPE/);
    await expect(guard.authorize({ name: "mcp.call", args: { name: "proxy.search", arguments: { query: "api.example.test" } } })).resolves.toBeTypeOf("function");
  });

  it("allows direct writes outside the project while blocking canonical files, other subagents, symlinks into project, and a distinct main projectRoot", async () => {
    const recon = fixture("hacker_recon");
    await expect(recon.guard.authorize({ name: "shell.exec", args: { command: `mkdir -p evidence/recon surfaces "${join(recon.runDir, "evidence")}" 2>/dev/null` } })).resolves.toBeTypeOf("function");
    await expect(recon.guard.authorize({ name: "shell.exec", args: { command: "(echo hi >/dev/null)" } })).resolves.toBeTypeOf("function");
    const tester = fixture("hacker_tester");
    await expect(tester.guard.authorize({ name: "shell.exec", args: { command: "cp $R/evidence/p3-probe1.txt evidence/p3-probe1.txt 2>&1; ls -l evidence/p3-probe1.txt 2>&1" } })).resolves.toBeTypeOf("function");
    await expect(tester.guard.authorize({ name: "shell.exec", args: { command: "echo hi &> evidence/out.txt" } })).resolves.toBeTypeOf("function");
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.targetDir, "findings", "CAND-P3-login-stacktrace-leak.md") } })).resolves.toBeTypeOf("function");
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.targetDir, "evidence", "index.jsonl") } })).rejects.toThrow(/Write denied/);
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.targetDir, "findings", "F-01-confirmed.md") } })).rejects.toThrow(/Write denied/);
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.targetDir, ".clai-orchestration", "state.json") } })).rejects.toThrow(/Write denied/);
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.targetDir, ".clai-orchestration", "runs", "child-2", "notes.md") } })).rejects.toThrow(/Write denied/);
    const outside = mkdtempSync(join(tmpdir(), "clai-outside-ok-"));
    dirs.push(outside);
    await expect(recon.guard.authorize({ name: "fs.write", args: { path: join(outside, "tool-config.json") } })).resolves.toBeTypeOf("function");
    await expect(recon.guard.authorize({ name: "shell.exec", args: { command: `echo note > "${join(outside, "notes.txt")}"`, cwd: outside } })).resolves.toBeTypeOf("function");
    symlinkSync(join(tester.targetDir, "ledger.md"), join(outside, "ledger-alias.md"));
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(outside, "ledger-alias.md") } })).rejects.toThrow(/Write denied/);
    const mainProject = mkdtempSync(join(tmpdir(), "clai-main-project-"));
    dirs.push(mainProject);
    const splitGuard = new HackerScopeGuard({
      role: "hacker_recon", targetDir: recon.targetDir, projectRoot: mainProject, runDir: recon.runDir,
      sharedDir: recon.sharedDir, ownedSurfaceIds: ["S-001"], sessionId: "sess-1", loadScope: async () => undefined,
    });
    await expect(splitGuard.authorize({ name: "fs.write", args: { path: join(mainProject, "src", "cli.ts") } })).rejects.toThrow(/main project folder/);
    await expect(splitGuard.authorize({ name: "fs.write", args: { path: join(outside, "recon-scratch.txt") } })).resolves.toBeTypeOf("function");
    await expect(splitGuard.authorize({ name: "fs.write", args: { path: join(recon.runDir, "map.md") } })).resolves.toBeTypeOf("function");
  });
});

describe("hacker shard writes name the destination and keep the child's own work editable", () => {
  const shell = (command: string, cwd: string) => ({ name: "shell.exec", args: { command, cwd } });
  const done = { ok: true, output: "" };

  it("resolves $CLAI_RUN_DIR, ${CLAI_SHARED_DIR} and $CLAI_TARGET_DIR in shell.exec destinations only", async () => {
    const { guard, runDir, targetDir } = fixture("hacker_tester", undefined, undefined, false);
    await expect(guard.authorize(shell('subfinder -d x 2> "$CLAI_RUN_DIR/subfinder.err"', runDir))).resolves.toBeTypeOf("function");
    await expect(guard.authorize(shell("tool > ${CLAI_SHARED_DIR}/hosts.txt", runDir))).resolves.toBeTypeOf("function");
    await expect(guard.authorize(shell('echo x > "$CLAI_TARGET_DIR/ledger.md"', runDir))).rejects.toThrow(`resolves to ${join(targetDir, "ledger.md")}`);
    await expect(guard.authorize(shell('echo x > "$OTHER_DIR/out.txt"', runDir))).rejects.toThrow(/unresolved destination/);
    await expect(guard.authorize(shell('echo x > "$CLAI_RUN_DIRX/out.txt"', runDir))).rejects.toThrow(/unresolved destination/);
    await expect(guard.authorize({ name: "terminal.send", args: { id: "t1", text: 'echo x > "$CLAI_RUN_DIR/out.txt"' } })).rejects.toThrow(/unresolved destination/);
  });

  it("does not substitute a shard variable the command itself rebinds", async () => {
    const { guard, runDir } = fixture("hacker_tester", undefined, undefined, false);
    const rebinding = [
      'CLAI_RUN_DIR=/etc; echo x > "$CLAI_RUN_DIR/out.txt"', 'export CLAI_RUN_DIR=/etc && echo x > "$CLAI_RUN_DIR/out.txt"',
      "unset CLAI_RUN_DIR; echo x > $CLAI_RUN_DIR/out.txt", `printf -v CLAI_RUN_DIR '%s' "$CLAI_TARGET_DIR"; echo x > "$CLAI_RUN_DIR/ledger.md"`,
      'mapfile CLAI_RUN_DIR < list; echo x > "$CLAI_RUN_DIR/out.txt"', 'for CLAI_RUN_DIR in /etc; do echo x > "$CLAI_RUN_DIR/out.txt"; done',
    ];
    for (const command of rebinding) await expect(guard.authorize(shell(command, runDir))).rejects.toThrow(/unresolved destination/);
    const reading = [
      'echo CLAI_RUN_DIR is set > "$CLAI_RUN_DIR/out.txt"', 'read line < "$CLAI_RUN_DIR/in.txt"; echo "$line" > "$CLAI_RUN_DIR/out.txt"',
      `printf '%s' x > "$CLAI_RUN_DIR/out.txt"`,
    ];
    for (const command of reading) await expect(guard.authorize(shell(command, runDir))).resolves.toBeTypeOf("function");
  });

  it("resolves %CLAI_RUN_DIR% and leaves $CLAI_RUN_DIR literal under cmd.exe", async () => {
    const { guard, runDir } = fixture("hacker_tester", undefined, undefined, true);
    await expect(guard.authorize(shell("tool > %CLAI_RUN_DIR%/out.txt", runDir))).resolves.toBeTypeOf("function");
    await expect(guard.authorize(shell('tool > "$CLAI_RUN_DIR/out.txt"', runDir))).rejects.toThrow(/unresolved destination/);
  });

  it("names the resolved path, the cd that moved the command and the exact alternative", async () => {
    const tester = fixture("hacker_tester");
    await expect(tester.guard.authorize(shell(`cd "${tester.targetDir}" && tool > out.txt`, tester.runDir))).rejects.toThrow(
      `Write denied: out.txt resolves to ${join(tester.targetDir, "out.txt")}, outside your shard (the command's cd moved the working directory to ${tester.targetDir}). ` +
      `Write it to ${join(tester.runDir, "out.txt")} (or shared/out.txt if other children need it).`,
    );
    const script = join(tester.targetDir, "scripts", "t8_schema_analyze.py");
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: script } })).rejects.toThrow(
      `Write denied: ${script} is outside your shard. Write it to ${join(tester.runDir, "scripts", "t8_schema_analyze.py")} (or shared/t8_schema_analyze.py if other children need it).`,
    );
    const reviewer = fixture("hacker_reviewer");
    await expect(reviewer.guard.authorize({ name: "fs.write", args: { path: join(reviewer.sharedDir, "x.md") } })).rejects.toThrow(
      `outside your shard. Write it to ${join(reviewer.runDir, "x.md")}.`,
    );
    const reporter = fixture("hacker_reporter");
    await expect(reporter.guard.authorize({ name: "fs.write", args: { path: join(reporter.targetDir, "submission", "F-02-other", "report.md") } })).rejects.toThrow(
      "outside your shard. Write it to submission/F-01-*/report.md.",
    );
    await expect(tester.guard.authorize({ name: "fs.write", args: { path: join(tester.runDir, "created.json") } })).rejects.toThrow(/run metadata/);
  });

  it("lets a child keep editing the shared files it created, across a guard rebuild, and nobody else", async () => {
    const first = fixture("hacker_tester");
    const notes = join(first.sharedDir, "notes.md");
    const create = { name: "fs.write", args: { path: notes, content: "one" } };
    await first.guard.authorize(create);
    writeFileSync(notes, "one");
    first.guard.recordCompleted(create, done);
    const edit = { name: "fs.edit", args: { path: notes, oldText: "one", newText: "two" } };
    await expect(first.guard.authorize(edit)).resolves.toBeTypeOf("function");
    await expect(first.guard.authorize(shell(`echo more >> "${notes}"`, first.runDir))).resolves.toBeTypeOf("function");
    const rebuilt = new HackerScopeGuard({
      role: "hacker_tester", targetDir: first.targetDir, runDir: first.runDir, sharedDir: first.sharedDir,
      ownedSurfaceIds: ["S-001"], sessionId: "sess-1", loadScope: async () => undefined,
    });
    await expect(rebuilt.authorize(edit)).resolves.toBeTypeOf("function");
    const otherRun = join(first.targetDir, ".clai-orchestration", "runs", "child-2");
    mkdirSync(otherRun, { recursive: true });
    const other = new HackerScopeGuard({
      role: "hacker_tester", targetDir: first.targetDir, runDir: otherRun, sharedDir: first.sharedDir,
      ownedSurfaceIds: ["S-002"], sessionId: "sess-1", loadScope: async () => undefined,
    });
    await expect(other.authorize(edit)).rejects.toThrow(/existing shared work/);
  });

  it("keeps ownership it could not save without failing the call, and saves it on a later completion", async () => {
    const { guard, targetDir, runDir, sharedDir } = fixture("hacker_tester");
    const record = join(runDir, "created.json");
    mkdirSync(record);
    const notes = join(sharedDir, "notes.md");
    const create = { name: "fs.write", args: { path: notes, content: "one" } };
    await guard.authorize(create);
    writeFileSync(notes, "one");
    expect(() => guard.recordCompleted(create, done)).not.toThrow();
    const edit = { name: "fs.edit", args: { path: notes, oldText: "one", newText: "two" } };
    await expect(guard.authorize(edit)).resolves.toBeTypeOf("function");
    rmSync(record, { recursive: true });
    guard.recordCompleted({ name: "fs.read", args: { path: notes } }, done);
    const rebuilt = new HackerScopeGuard({
      role: "hacker_tester", targetDir, runDir, sharedDir, ownedSurfaceIds: ["S-001"], sessionId: "sess-1", loadScope: async () => undefined,
    });
    await expect(rebuilt.authorize(edit)).resolves.toBeTypeOf("function");
  });

  it("keeps the creations a partly failed fs.writeMany confirmed, and only those", async () => {
    const { guard, sharedDir } = fixture("hacker_tester");
    const [written, failed] = [join(sharedDir, "a.md"), join(sharedDir, "b.md")];
    const batch = { name: "fs.writeMany", args: { files: [{ path: written, content: "a" }, { path: failed, content: "b" }] } };
    await guard.authorize(batch);
    writeFileSync(written, "a");
    writeFileSync(failed, "b");
    const change = buildFileChange({ path: written, before: "", after: "a", kind: "create" });
    guard.recordCompleted(batch, { ok: false, output: `Failed 1 file(s):\n  ${failed}: EACCES`, fileChanges: [change] });
    await expect(guard.authorize({ name: "fs.write", args: { path: written, content: "aa" } })).resolves.toBeTypeOf("function");
    await expect(guard.authorize({ name: "fs.write", args: { path: failed, content: "bb" } })).rejects.toThrow(/existing shared work/);
  });

  it("follows a terminal's cwd from terminal.start and literal cd, and forgets it after a dynamic cd", async () => {
    const { guard, runDir, targetDir } = fixture("hacker_tester");
    const start = { name: "terminal.start", args: { command: "bash", cwd: runDir } };
    await guard.authorize(start);
    guard.recordCompleted(start, { ok: true, output: "", interactiveSession: { operation: "start", sessionId: "t1" } });
    const send = (text: string) => ({ name: "terminal.send", args: { id: "t1", text } });
    await expect(guard.authorize(send("curl -s https://api.example.test/ > out.html"))).resolves.toBeTypeOf("function");
    guard.recordCompleted(send(`cd "${targetDir}"`), done);
    await expect(guard.authorize(send("echo x > ledger.md"))).rejects.toThrow(`ledger.md resolves to ${join(targetDir, "ledger.md")}`);
    guard.recordCompleted(send(`cd "${runDir}"`), done);
    await expect(guard.authorize(send("echo x > notes.txt"))).resolves.toBeTypeOf("function");
    guard.recordCompleted(send('cd "$WORK"'), done);
    await expect(guard.authorize(send("echo x > notes.txt"))).rejects.toThrow(/unresolved destination/);
  });

  it("does not follow a cd into a directory that does not exist", async () => {
    const { guard, runDir, targetDir } = fixture("hacker_tester");
    const start = { name: "terminal.start", args: { command: "bash", cwd: targetDir } };
    await guard.authorize(start);
    guard.recordCompleted(start, { ok: true, output: "", interactiveSession: { operation: "start", sessionId: "t1" } });
    const send = (text: string) => ({ name: "terminal.send", args: { id: "t1", text } });
    guard.recordCompleted(send(`cd "${join(runDir, "missing")}"`), done);
    await expect(guard.authorize(send("echo x > ledger.md"))).rejects.toThrow(/unresolved destination/);
  });

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)("does not follow a cd into a directory it cannot enter", async () => {
    const { guard, runDir, targetDir } = fixture("hacker_tester");
    const locked = join(runDir, "locked");
    mkdirSync(locked, { mode: 0o600 });
    const start = { name: "terminal.start", args: { command: "bash", cwd: targetDir } };
    await guard.authorize(start);
    guard.recordCompleted(start, { ok: true, output: "", interactiveSession: { operation: "start", sessionId: "t1" } });
    const send = (text: string) => ({ name: "terminal.send", args: { id: "t1", text } });
    guard.recordCompleted(send(`cd "${locked}"`), done);
    await expect(guard.authorize(send("echo x > ledger.md"))).rejects.toThrow(/unresolved destination/);
  });

  it("does not record shell creation ownership when the command fails or does not create the file", async () => {
    const { guard, sharedDir } = fixture("hacker_tester");
    const target = join(sharedDir, "maybe.txt");
    const failed = { name: "shell.exec", args: { command: `echo x > "${target}"` } };
    await guard.authorize(failed);
    guard.recordCompleted(failed, { ok: false, exitCode: 1, output: "failed" });
    writeFileSync(target, "other-worker");
    await expect(guard.authorize({ name: "fs.write", args: { path: target } })).rejects.toThrow(/existing shared work/);
  });

  it("forgets terminal cwd after a chained cd that may not execute", async () => {
    const { guard, runDir, targetDir } = fixture("hacker_tester");
    const start = { name: "terminal.start", args: { command: "bash", cwd: runDir } };
    await guard.authorize(start);
    guard.recordCompleted(start, { ok: true, output: "", interactiveSession: { operation: "start", sessionId: "t1" } });
    const send = (text: string) => ({ name: "terminal.send", args: { id: "t1", text } });
    guard.recordCompleted(send(`false && cd "${targetDir}"`), done);
    await expect(guard.authorize(send("echo x > out.txt"))).rejects.toThrow(/unresolved destination/);
  });

  it("treats uncertain shell syntax as having an unknown final cwd", async () => {
    const { shellFilesystemEffects } = await import("../../src/safety/shell-filesystem-effects.js");
    const posix = shellFilesystemEffects("cd /tmp && echo 'unclosed", "/work", 0, { windowsShell: false });
    expect(posix.uncertainCwd).toBe(true);
    expect(posix.finalCwd).toBeUndefined();
    const win = shellFilesystemEffects('cd C:\\tmp && echo "unclosed', "C:\\work", 0, { windowsShell: true });
    expect(win.uncertainCwd).toBe(true);
    expect(win.finalCwd).toBeUndefined();
  });

  it("allows literal relative destinations alongside cleanly terminated heredocs, here-strings and brace args", async () => {
    const { guard, runDir } = fixture("hacker_tester", undefined, undefined, false);
    await expect(guard.authorize(shell(`cd "${runDir}" && cat <<'EOF' > notes.md\nhello\nEOF`, runDir))).resolves.toBeTypeOf("function");
    await expect(guard.authorize(shell(`cat <<< "hello" > out.txt`, runDir))).resolves.toBeTypeOf("function");
    await expect(guard.authorize(shell(`echo {a,b} > out.txt`, runDir))).resolves.toBeTypeOf("function");
    const python = shell(`cd "${runDir}" && ls -la | head -30; python3 - <<'EOF'\nif 300000 > 200000:\n    print('ok')\nEOF`, runDir);
    await expect(guard.authorize(python)).resolves.toBeTypeOf("function");
    await expect(guard.authorize(shell(`cat <<EOF > out.txt\nunterminated`, runDir))).rejects.toThrow(/unresolved destination/);
  });
});

it.each(["hacker_reviewer", "hacker_reporter"] as const)("applies listed target restrictions to %s MCP calls, not unlisted documentation", async role => {
  const check = (scope: EngagementScope, url: string) => fixture(role, scope).guard.checkMcpArguments({ request: { url } });
  const url = "https://api.example.test/restricted";
  const expired = { ...activeScope, expiresAt: "2000-01-01T00:00:00Z" };
  await expect(check(expired, url)).rejects.toThrow(/time window/);
  await expect(check({ ...activeScope, allowedPorts: [8080] }, url)).rejects.toThrow(/port/);
  await expect(check({ ...activeScope, allowedPaths: ["/docs"] }, url)).rejects.toThrow(/path/);
  await expect(check(expired, "https://docs.example.org/")).resolves.toBeUndefined();
});

it("checks the method on the nested MCP request containing the URL", async () => {
  const { guard } = fixture("hacker_reviewer", { ...activeScope, allowedMethods: ["GET"] });
  const request = { method: "POST", url: "https://api.example.test/" };
  await expect(guard.checkMcpArguments({ arguments: { request } })).rejects.toThrow(/method is not authorized/);
});
