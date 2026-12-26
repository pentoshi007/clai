import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { batchLane } from "../../src/agent/turn/loop/call-scheduling.js";
import { classifyToolCall } from "../../src/safety/classifier.js";
import type { ToolCall } from "../../src/types.js";
import { batch, bind, command, receipt } from "./scheduling-fixture.js";

beforeEach(() => {
  vi.spyOn(os, "availableParallelism").mockReturnValue(8);
  vi.spyOn(process, "availableMemory").mockReturnValue(4 * 1024 ** 3);
});

afterEach(() => { vi.restoreAllMocks(); });

function lane(call: ToolCall, mode: "default" | "allow-all" | "full-access" = "full-access") {
  const bound = bind([call])[0]!;
  return batchLane(bound.call, bound, undefined, mode);
}

describe("verification admission", () => {
  it.each([
    "npm run build", "npm run --silent typecheck", "pnpm lint", "yarn run type-check", "bun test", "tsc --noEmit",
    "vitest run test/widget.test.ts", "node --test test/suite.js", "jest unit.test.js", "python3 -m pytest tests/test_ui.py",
    'cd "/Users/User Name/work" && gtimeout 5m bun run test/ui.native.ts > "/tmp/one log.log" 2>&1',
    'cd /d "D:\\Project Files" && npm.cmd run build > C:\\Temp\\Build.log 2>&1',
    'bun.exe run "test\\ui navigation.native.ts"', 'node.exe --test "C:\\Work Folder\\test\\page.test.js"',
  ])("recognizes an unhinted foreground check: %s", input => {
    expect(lane({ name: "shell.exec", args: { command: input, timeoutMs: 150000 } })).toBe("verification");
  });

  it.each(["cd src && git status --short", "timeout 5 rg answer src", "sleep 1 && echo done", "Get-Process", "Start-Sleep -Milliseconds 50"])(
    "recognizes an ordinary inspection: %s", input => {
      expect(lane({ name: "shell.exec", args: { command: input } })).toBe(true);
    },
  );

  it.each([
    "npm install", "npm run deploy", "npm run build --watch", "bun run dev", "pnpm lint --fix", "npm test -- --port 8000",
    "node test/fixture.js", "bun run dist/app.test.js", "node --test build/smoke.js", "npm run build && npm publish",
    "sudo npm run build", "timeout 5 npm install", "node --test a.js &", "node --test a.js | tee out.log",
    "npm run build > file.ts", "npm run build >> out.log", "npm run build > $TMP/output.log", "npm run build > %TMP%\\out.log",
    'npm run build > one.log 2>&1; rc=$?; tail -20 two.log; echo "EXIT=$rc"',
    'npm run build > one.log 2>&1; rc=$?; tail -20 one.log; echo "EXIT=$rc"; touch one.log',
    'cd "$(pwd)" && npm run build', 'node --test "$(echo x).js"', 'npm run build\nnode --test test.js',
  ])("keeps uncertain and shared effects exclusive even with after:[]: %s", input => {
    expect(lane(command(input))).toBe(false);
  });

  it("preserves confirmation and background barriers", () => {
    const build = command("npm run build");
    expect(classifyToolCall(build).level).toBe("confirm");
    expect(lane(build, "default")).toBe(false);
    expect(lane(build, "allow-all")).toBe("verification");
    expect(lane(command("npm run build", { responder: true }))).toBe(false);
    expect(lane(command("npm run build", { background: "always" }))).toBe(false);
    expect(lane(command("npm run build", { background: "never" }))).toBe("verification");
  });
});

describe("resource ordering", () => {
  it.each([false, true])("does not assume an entire suite ignores build output (declared independent=%s)", async explicit => {
    const suite = explicit ? command("npm test") : { name: "shell.exec", args: { command: "npm test" } };
    const { run, started } = batch([command("npm run build"), suite, command("npm run lint")]);
    const done = run();
    const first = [...started];
    await done;
    expect(first).toEqual(explicit ? ["1", "2", "3"] : ["1", "3"]);
    expect(started).toHaveLength(3);
  });

  it.each([
    ["npm run build", "pnpm build"],
    ["npm run type-check", "tsc --noEmit"],
    ["bun run test/ui.native.ts", "bun.exe run .\\test\\UI.native.ts"],
    ["node --test spec.test.js", "npm test"],
    ["npm test", "node --test spec.test.js"],
    ["npm run build > /tmp/result.log", "bun run test/ui.native.ts > ./RESULT.log 2>&1"],
    ['npm.cmd run build > "C:\\Logs\\A.log" 2>&1', 'node.exe --test one.js > c:/logs/a.LOG 2>&1'],
  ])("orders %s before %s without blocking unrelated work or propagating failure", async (first, second) => {
    const { run, started, recorded } = batch([command(first), command(second), command("npm run lint")], 2);
    const slow = Promise.withResolvers<void>();
    const done = run({ execute: async (call, id) => {
      if (id === "1") await slow.promise;
      return receipt(call, { ok: id !== "1" });
    } });
    await new Promise<void>(resolve => setImmediate(resolve));
    const beforeRelease = [...started];
    slow.resolve();
    await done;
    expect(beforeRelease).toEqual(["1", "3"]);
    expect(started).toEqual(["1", "3", "2"]);
    expect([...recorded.keys()]).toEqual(["1", "2", "3"]);
    expect(recorded.get("2")?.ok).toBe(true);
  });

  it("holds a shared log behind an invalid call and skips work if the owner was sent to the background", async () => {
    const { run, started, recorded } = batch([
      command("npm run build > progress.log"), command("npm run typecheck > progress.log", { after: [8] }),
      command("node --test one.js > progress.log"), command("npm run lint"),
    ]);
    await run({ execute: async (call, id) => receipt(call, id !== "1" ? {} : {
      backgroundJob: { id: "handed-off", status: "running", artifactPath: "log" },
    }) });
    expect(started).toEqual(["1", "4"]);
    expect(recorded.get("3")?.skipped).toBe(true);
  });

  it.each(["EXIT=9", "missing marker", "EXIT=0"])("checks the wrapped command status, not just the final echo: %s", async output => {
    const { run, started } = batch([
      command('npm run build > out.log 2>&1; rc=$?; tail -n 15 out.log; echo "EXIT=$rc"'),
      command("node --test smoke.js", { after: [1] }), command("npm run lint"),
    ]);
    await run({ execute: async call => receipt(call, { exitCode: 0, output }) });
    expect(started).toEqual(output === "EXIT=0" ? ["1", "3", "2"] : ["1", "3"]);
  });

  it("never crosses a read of build output, a write, or an unrecognized script", async () => {
    const { run } = batch([
      command("npm run build"), { name: "fs.read", args: { path: "dist/index.js" } }, command("node --test smoke.js"),
      command("npm run generate"), command("npm run lint"), { name: "fs.write", args: { path: "x", content: "x" } },
    ]);
    let active = 0;
    let peak = 0;
    await run({ execute: async call => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return receipt(call);
    } });
    expect(peak).toBe(1);
  });

  it("does not start queued checks or release a log waiter after cancellation", async () => {
    const { run, started, round } = batch([
      command("npm run build"), command("npm run build"), command("npm run lint"), command("npm test"),
    ], 2);
    await run({ execute: async (call, id) => ({ ...receipt(call), aborted: id === "1" }) });
    expect(started).toEqual(["1", "3"]);
    expect(round.aborted).toBe(true);
  });
});
