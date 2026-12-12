import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectCapabilities } from "../../../src/ui-core/bootstrap/capabilities.js";
import { matchTerminalBackground } from "../../../src/ui-core/bootstrap/terminal-background.js";

function setup(overrides: NodeJS.ProcessEnv = {}, raw = true) {
  const stdin = Object.assign(new EventEmitter(), { isRaw: raw });
  const proc = new EventEmitter();
  const writes: string[] = [];
  const env = { TERM: "xterm-256color", COLORTERM: "truecolor", ...overrides };
  const capabilities = detectCapabilities({ env, stdinIsTTY: true, stdoutIsTTY: true, columns: 92, rows: 31 });
  const restore = matchTerminalBackground(capabilities, {
    stdin, proc, env, stdout: { write: text => writes.push(text) },
  });
  return { stdin, proc, writes, restore };
}

describe("terminal padding background", () => {
  afterEach(() => vi.useRealTimers());

  it("matches the dark canvas and restores the exact reported color across all split points", () => {
    const original = "rgb:0202/0D0D/1717";
    const reply = "\x1b]11;" + original + "\x1b\\";
    for (let i = 1; i < reply.length; i++) {
      const { stdin, proc, writes, restore } = setup();
      expect(writes).toEqual(["\x1b]11;?\x07"]);
      stdin.emit("data", Buffer.from(reply.slice(0, i)));
      expect(writes).toHaveLength(1);
      stdin.emit("data", reply.slice(i));
      expect(writes[1]).toBe("\x1b]11;#000000\x07");
      expect(stdin.listenerCount("data")).toBe(0);
      restore();
      restore();
      expect(proc.listenerCount("exit")).toBe(0);
      expect(writes.slice(2)).toEqual(["\x1b]11;" + original + "\x07"]);
    }
  });

  it("restores a light background on exit and leaves ordinary input listeners alone", () => {
    const { stdin, proc, writes, restore } = setup({ CLAI_THEME: "light" });
    const input = vi.fn();
    stdin.on("data", input);
    stdin.emit("data", "\x1b]11;rgb:ee/ee/ee\x07");
    stdin.emit("data", "/");
    expect(input).toHaveBeenLastCalledWith("/");
    proc.emit("exit");
    restore();
    expect(writes.slice(1)).toEqual(["\x1b]11;#fdfdfd\x07", "\x1b]11;rgb:ee/ee/ee\x07"]);
  });

  it.each([
    "\x1b]11;rgb:00/00/00\x07",
    "\x1b]11;rgb:ffff/ffff/ffff\x07",
    "\x1b]11;rgb:0101/0202/0303;bad\x07",
    "\x1b[200~\x1b]11;rgb:11/22/33\x07\x1b[201~",
    "\x1b]10;rgb:11/22/33\x07",
  ])("leaves matching, incompatible and invalid replies alone (%#)", reply => {
    const { stdin, writes, restore } = setup();
    stdin.emit("data", reply);
    restore();
    expect(writes).toHaveLength(1);
  });

  it("does nothing after timeout or early shutdown", () => {
    vi.useFakeTimers();
    for (const shutdown of [true, false]) {
      const { stdin, proc, writes, restore } = setup();
      if (shutdown) restore();
      else vi.advanceTimersByTime(501);
      stdin.emit("data", "\x1b]11;rgb:12/34/56\x07");
      expect(writes).toHaveLength(1);
      expect(stdin.listenerCount("data")).toBe(0);
      expect(proc.listenerCount("exit")).toBe(0);
    }
  });

  it("skips non-raw input, disabled colors and terminal multiplexers", () => {
    expect(setup({}, false).writes).toEqual([]);
    for (const env of [{ NO_COLOR: "1" }, { TERM: "dumb" }, { TERM: "screen-256color" }, { TMUX: "1" }]) {
      expect(setup(env).writes).toEqual([]);
    }
  });
});
