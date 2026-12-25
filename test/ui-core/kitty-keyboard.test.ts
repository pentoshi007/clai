import { describe, expect, it } from "vitest";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { shouldRequestKittyKeyboard } from "../../src/ui-core/bootstrap/kitty-keyboard.js";
import { runtimeTerminalOptions } from "../../src/session-runtime/terminal-options.js";

describe("kitty keyboard selection", () => {
  it.each([
    [{ TERM: "xterm-kitty" }, "darwin", true],
    [{ TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app" }, "darwin", true],
    [{ TERM: "xterm-256color", LC_TERMINAL: "iTerm2", SSH_TTY: "/dev/pts/1" }, "linux", true],
    [{ TERM: "alacritty" }, "linux", true],
    [{ TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" }, "darwin", false],
    [{ TERM: "xterm-256color", WT_SESSION: "1" }, "win32", false],
    [{ TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.3.1" }, "darwin", false],
    [{ TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.4.0" }, "darwin", true],
    [{ TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.3.1" }, "linux", true],
    [{ TERM: "xterm-ghostty", SSH_TTY: "/dev/pts/1" }, "linux", false],
    [{ TERM: "xterm-kitty", CLAI_KITTY_KEYBOARD: "0" }, "linux", false],
    [{ TERM: "xterm-256color", CLAI_KITTY_KEYBOARD: "1" }, "linux", true],
  ])("%j on %s requests it: %s", (env, platform, expected) => {
    expect(shouldRequestKittyKeyboard(env, platform)).toBe(expected);
  });

  it("still reports Shift+Enter support for Ghostty without the protocol", () => {
    const report = detectCapabilities({
      env: { TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.3.1" },
      stdoutIsTTY: true, stdinIsTTY: true, columns: 80, rows: 24, platform: "darwin",
    });
    expect(report).toMatchObject({ kittyKeyboard: false, canDistinguishShiftEnter: true });
  });

  it("keeps the decision through runtime attachment without forwarding new variables", () => {
    const { env } = runtimeTerminalOptions("classic", { TERM: "xterm-256color", LC_TERMINAL: "iTerm2" });
    expect(env).toEqual({ TERM: "xterm-256color", CLAI_KITTY_KEYBOARD: "1" });
  });
});
