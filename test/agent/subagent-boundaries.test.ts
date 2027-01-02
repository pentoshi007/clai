import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeImplementCall, prepareImplementCall } from "../../src/agent/subagents/implement-tools.js";
import { MAILBOX_LIMITS } from "../../src/agent/subagents/mailbox.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { executeReadOnlyCall } from "../../src/agent/subagents/read-only-tools.js";
import { runSubagentTool } from "../../src/agent/subagents/tools.js";
import type { SubagentWorkerInput } from "../../src/agent/subagents/types.js";
import { SubagentInbox } from "../../src/agent/turn/subagent-inbox.js";
import type { SteerInbox } from "../../src/agent/turn/steering.js";
import { useSubagentProject } from "../helpers/subagent-project-hooks.js";

const assignment = { title: "Inspect", prompt: "Find the caller", cwd: useSubagentProject(), provider: "openai" as const, model: "test" };
const signal = new AbortController().signal;
const shell = (command: string) => ({ name: "shell.exec", args: { command } });

const shellSpecificInspections = process.platform === "win32"
  ? ["grep -rn answer src 2>nul | head -20"]
  : ["grep -rn answer src 2>/dev/null | head -20", "sed -n '12,40p' src/index.ts", "git log --oneline | sed -n '2p'"];

describe("worker tool boundaries", () => {
  it.each([
    "git tag v2", "git diff --output=patch.txt", "git reset --hard", "git grep --open=viewer text", "git grep --open-files text",
    "sort -o file", "find . -delete", "cat input > result", "rg --pre=tool term", "ls && npm test", "cat $(pwd)/file",
    "git --no-pager branch new", "git branch --show-current -D topic", "git remote add x path", "git --no-pager diff --output=file",
    "sed -n '1,20p;w out' src/a.ts", "sed -n '1e id' file", "sed -n '2p' -i file",
  ])("does not dispatch %s as inspection", async command => {
    const execute = vi.fn();
    await expect(executeReadOnlyCall(assignment.cwd, shell(command), execute, {})).rejects.toThrow(/read-only/);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    "git status --short", "git tag --sort=-version:refname | head -10",
    "git --no-pager diff --stat", "git --no-optional-locks status -sb", "git branch --show-current", "git remote -v",
    "sed -n 12,40p src/index.ts", "git log --oneline | sed -n 2p", ...shellSpecificInspections,
  ])("allows bounded inspection: %s", async command => {
    const execute = vi.fn(async () => ({ ok: true, output: "result" }));
    await executeReadOnlyCall(assignment.cwd, shell(command), execute, {});
    expect(execute).toHaveBeenCalledWith({ name: "shell.exec", args: expect.objectContaining({ command }) }, {});
    expect((execute.mock.calls[0]?.[0] as { args: Record<string, unknown> }).args.background).toBeUndefined();
  });

  it("strips undeclared arguments from read-only web fetches", async () => {
    const execute = vi.fn(async () => ({ ok: true, output: "result" }));
    const url = "https://example.com/";
    await executeReadOnlyCall(assignment.cwd, { name: "web.fetch", args: { url, method: "POST", own: true, headers: { test: "test" }, body: "text" } }, execute, {});
    expect(execute).toHaveBeenCalledWith({ name: "web.fetch", args: { url } }, {});
  });

  it("rechecks all targets after authorization and rejects link aliases to other files", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "clai-boundary-")));
    const workspace = { isolation: "shared" as const, source: root, checkout: root, cwd: root };
    const ctx = { workspace, scope: [root], authorize: async () => true };
    const execute = vi.fn();
    try {
      const original = join(root, "unowned");
      await mkdir(original);
      await writeFile(join(original, "target"), "original");
      await symlink(original, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
      await link(join(original, "target"), join(root, "another"));
      for (const path of ["alias/target", "another", ".git/index"]) {
        const files = [{ path: "owned", content: "new" }, { path, content: "change" }];
        const call = await prepareImplementCall(ctx, { name: "fs.writeMany", args: { files } });
        await expect(executeImplementCall(ctx, call, execute, {})).rejects.toThrow(/denied|blocked/i);
      }
      await expect(prepareImplementCall(ctx, shell("npm run build"))).resolves.toMatchObject({ args: { command: "npm run build" } });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function setup() {
  let accept!: (input: SubagentWorkerInput) => void;
  const started = new Promise<SubagentWorkerInput>(resolve => { accept = resolve; });
  const manager = new SubagentManager("directed", { worker: input => new Promise<string>(resolve => {
    accept(input);
    input.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
  }) });
  manager.setEnabled(true);
  const { id } = manager.start(assignment);
  const listeners = new Set<() => void>();
  let pending = false;
  const steering: SteerInbox = {
    pending: () => pending,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    claim: () => undefined,
  };
  const interrupt = () => { pending = true; for (const listener of listeners) listener(); };
  return { started, manager, id, listeners, interrupt, steering };
}

describe("directed work and joins", () => {
  it.each(["any", "specific", "final"])("wakes a %s wait on user input and leaves the worker running", async kind => {
    const { manager, id, started, listeners, interrupt, steering } = setup();
    try {
      const input = await started;
      const inbox = new SubagentInbox(manager, manager.parentSessionId, []);
      const waiting = kind === "final" ? inbox.beforeFinal(signal, undefined, steering)
        : runSubagentTool({ name: "subagent.wait", args: kind === "any" ? {} : { id } }, { ...assignment, manager, steering }, signal);
      expect(listeners.size).toBe(1);
      interrupt();
      const result = await waiting;
      if (kind === "final") expect(result).toBe(true);
      else expect(result).toMatchObject({ ok: true, output: expect.stringContaining("interrupted") });
      expect(listeners.size).toBe(0);
      expect(input.signal.aborted).toBe(false);
      expect(manager.get(id)?.status).toBe("running");
    } finally {
      manager.dispose();
    }
  });

  it("queues bounded messages for the running attempt and names their sender", async () => {
    const { manager, id, started } = setup();
    try {
      const input = await started;
      const send = (message: string) => runSubagentTool({ name: "subagent.send", args: { id, message } }, { ...assignment, manager }, signal);
      expect((await send("a".repeat(4001))).ok).toBe(false);
      expect((await send("Check only the caller")).ok).toBe(true);
      manager.send(id, { text: "Skip the tests", from: "user" });
      expect(manager.get(id)).toMatchObject({ attempt: 1, inbox: [{ from: "main" }, { from: "user" }] });
      expect(input.takeMessages?.()).toMatchObject([{ from: "main", text: "Check only the caller" }, { from: "user", text: "Skip the tests" }]);
      expect(input.takeMessages?.()).toEqual([]);
      for (let index = 0; index < MAILBOX_LIMITS.unread; index += 1) expect((await send(`Note ${index}`)).ok).toBe(true);
      expect(await send("One too many")).toMatchObject({ ok: false, output: expect.stringContaining("already waiting") });
      expect(() => manager.start({ ...assignment, maxToolCalls: 151 })).toThrow(/150/);
      for (const maxRuntimeMs of [999, 2000.5, 2_147_483_648]) {
        expect(() => manager.start({ ...assignment, maxRuntimeMs })).toThrow(/maxRuntimeMs/);
      }
    } finally {
      manager.dispose();
    }
  });
});
