import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeImplementCall, prepareImplementCall, type ImplementCallContext } from "../../src/agent/subagents/implement-tools.js";
import type { SubagentManager } from "../../src/agent/subagents/manager.js";
import { normalizeScope } from "../../src/agent/subagents/scope.js";
import { SharedCommands } from "../../src/agent/subagents/shared-commands.js";
import { withMainVerificationLane } from "../../src/agent/subagents/tools.js";
import { acquireVerificationLane, laneHolder } from "../../src/agent/subagents/verification-lane.js";
import type { ToolCall, ToolResult } from "../../src/types.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
const never = () => new AbortController().signal;
const ignore = (): void => undefined;

describe("verification lane", () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "clai-lane-")));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("grants the lane in FIFO order and names the current holder to each waiter", async () => {
    const order: string[] = [];
    const waits: string[] = [];
    const first = await acquireVerificationLane(root, laneHolder("A", "npm test"), never(), ignore);
    const take = async (title: string) => {
      const release = await acquireVerificationLane(root, laneHolder(title, "npm test"), never(), (holder) => waits.push(`${title} waits for ${holder}`));
      order.push(title);
      return release;
    };
    const second = take("B");
    const third = take("C");
    await tick();
    expect(order).toEqual([]);
    expect(waits).toEqual(['B waits for "A": npm test', 'C waits for "A": npm test']);
    first();
    (await second)();
    (await third)();
    expect(order).toEqual(["B", "C"]);
    const again = await acquireVerificationLane(root, "D", never(), () => waits.push("D waited"));
    again();
    expect(waits).toHaveLength(2);
  });

  it("removes an aborted waiter so the lane passes to the next one", async () => {
    const first = await acquireVerificationLane(root, "A", never(), ignore);
    const controller = new AbortController();
    const stopped = acquireVerificationLane(root, "B", controller.signal, ignore);
    const next = acquireVerificationLane(root, "C", never(), ignore);
    controller.abort(new Error("stopped"));
    await expect(stopped).rejects.toThrow("stopped");
    first();
    const release = await next;
    release();
    release();
    await expect(acquireVerificationLane(root, "D", never(), () => { throw new Error("lane still held"); })).resolves.toBeTypeOf("function");
  });

  it("lets inspection commands run while a shared child's build waits for the lane", async () => {
    const executed: string[] = [];
    const notices: string[] = [];
    const execute = vi.fn(async (call: ToolCall): Promise<ToolResult> => {
      executed.push(String(call.args.command));
      return { ok: true, output: "done" };
    });
    const context: ImplementCallContext = {
      workspace: { isolation: "shared", source: root, checkout: root, cwd: root }, scope: normalizeScope(["src"], root), authorize: async () => true,
      commands: new SharedCommands({ root, title: "Child B", notify: (text) => notices.push(text) }),
    };
    const run = async (command: string) => executeImplementCall(context, await prepareImplementCall(context, { name: "shell.exec", args: { command } }), execute, {});
    const held = await acquireVerificationLane(root, laneHolder("Child A", "npm test -- --runInBand --reporter=verbose --coverage --watch=false --testTimeout=60000 --bail"), never(), ignore);
    await expect(run("git status --short")).resolves.toMatchObject({ ok: true });
    const build = run("npm test");
    await tick();
    expect(executed).toEqual(["git status --short"]);
    expect(notices).toEqual(['Waiting for the verification lane (held by "Child A": npm test -- --runInBand --reporter=verbose --coverage --watch=false --testTimeou)']);
    held();
    await expect(build).resolves.toMatchObject({ ok: true });
    expect(executed).toEqual(["git status --short", "npm test"]);
  });

  it("runs two shared children's test commands one after the other and frees the lane when the waiter stops", async () => {
    const notices: string[] = [];
    const child = (title: string) => new SharedCommands({ root, title, notify: (text) => notices.push(`${title}: ${text}`) });
    let finishFirst!: () => void;
    const first = child("Auth").run("npm test", "shell", () => new Promise<string>((resolve) => { finishFirst = () => resolve("auth passed"); }));
    await tick();
    const stopper = new AbortController();
    const started = vi.fn(async () => "never");
    const stopped = child("Database").run("npm test", "shell", started, stopper.signal);
    const third = vi.fn(async () => "billing passed");
    const queued = child("Billing").run("npm test", "shell", third);
    await tick();
    expect(notices).toEqual(['Database: Waiting for the verification lane (held by "Auth": npm test)', 'Billing: Waiting for the verification lane (held by "Auth": npm test)']);
    stopper.abort(new Error("stopped"));
    await expect(stopped).rejects.toThrow("stopped");
    expect(third).not.toHaveBeenCalled();
    finishFirst();
    await expect(first).resolves.toMatchObject({ result: "auth passed" });
    await expect(queued).resolves.toMatchObject({ result: "billing passed" });
    expect(started).not.toHaveBeenCalled();
  });

  it("makes the main agent's foreground build wait while a child holds the lane and writes the notice", async () => {
    const manager = { hasSharedWriters: true } as unknown as SubagentManager;
    const notices: string[] = [];
    const held = await acquireVerificationLane(root, laneHolder("Child", "npm test"), never(), ignore);
    const work = vi.fn(async () => "built");
    const shell = (args: Record<string, unknown>): ToolCall => ({ name: "shell.exec", args: { cwd: root, ...args } });
    const waiting = withMainVerificationLane(manager, shell({ command: "npm run build" }), never(), (text) => notices.push(text), work);
    for (const args of [{ command: "ls src" }, { command: "npm run build", background: "always" }, { command: "npm run build", responder: true }]) {
      await expect(withMainVerificationLane(manager, shell(args), never(), (text) => notices.push(`unexpected ${text}`), async () => "free")).resolves.toBe("free");
    }
    await tick();
    expect(work).not.toHaveBeenCalled();
    expect(notices).toEqual(['Waiting for the verification lane (held by "Child": npm test)']);
    held();
    await expect(waiting).resolves.toBe("built");
    const heldAgain = await acquireVerificationLane(root, laneHolder("Child", "npm test"), never(), ignore);
    const forced = withMainVerificationLane(manager, shell({ command: "npm run build", background: "never", responder: true }), never(), ignore, async (laneHeld) => laneHeld);
    heldAgain();
    await expect(forced).resolves.toBe(true);
    const idle = { hasSharedWriters: false } as unknown as SubagentManager;
    const blocker = await acquireVerificationLane(root, "Child", never(), ignore);
    await expect(withMainVerificationLane(idle, shell({ command: "npm run build" }), never(), ignore, async () => "no writers")).resolves.toBe("no writers");
    blocker();
  });

  it("frees the lane when the main agent's wait is cancelled", async () => {
    const manager = { hasSharedWriters: true } as unknown as SubagentManager;
    const held = await acquireVerificationLane(root, "Child", never(), ignore);
    const controller = new AbortController();
    const work = vi.fn(async () => "built");
    const waiting = withMainVerificationLane(manager, { name: "shell.exec", args: { command: "npm test", cwd: root } }, controller.signal, ignore, work);
    controller.abort(new Error("Esc"));
    await expect(waiting).rejects.toThrow("Esc");
    held();
    expect(work).not.toHaveBeenCalled();
    const release = await acquireVerificationLane(root, "next", never(), () => { throw new Error("lane still held"); });
    release();
  });
});
