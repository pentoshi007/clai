import { afterEach, describe, expect, it } from "vitest";
import { KITTY_KEYBOARD_OFF, KITTY_KEYBOARD_ON, KITTY_KEYBOARD_QUERY } from "../../../src/classic/bootstrap/kitty-negotiation.js";
import { createTerminalSession } from "../../../src/classic/bootstrap/terminal-session.js";
import { chordFromKey } from "../../../src/classic/input/chord-from-key.js";
import { RawDecoder, type RawDecoderOptions } from "../../../src/classic/input/raw-decoder.js";
import { windowsConsoleInput } from "../../../src/classic/input/windows-console.js";
import { createHarness, type Harness } from "../app/harness.js";

let h: Harness | undefined;
afterEach(() => { h?.dispose(); h = undefined; });

function chords(bytes: string, options: RawDecoderOptions = {}): string[] {
  const decoder = new RawDecoder(options);
  return [...decoder.push(bytes), ...decoder.flush()].flatMap((event) => (event.type === "key" ? [chordFromKey(event.key)] : []));
}

function typedThen(bytes: string, text = "hello world foobar"): string {
  h = createHarness();
  h.wiring.composer.setText(text);
  h.wiring.handleData(bytes);
  return h.wiring.composer.text;
}

describe("deleting in the composer with terminal byte sequences", () => {
  it.each([
    ["ESC DEL", "\x1b\x7f"],
    ["ESC BS", "\x1b\b"],
    ["ctrl+w", "\x17"],
    ["CSI u", "\x1b[127;3u"],
    ["modifyOtherKeys", "\x1b[27;3;127~"],
    ["shifted", "\x1b[127;4u"],
  ])("option/alt+backspace sent as %s deletes one word", (_name, bytes) => {
    expect(typedThen(bytes)).toBe("hello world ");
  });

  it("keeps deleting word by word", () => {
    expect(typedThen("\x1b\x7f\x1b\x7f")).toBe("hello ");
  });

  it.each([
    ["ctrl+u", "\x15"],
    ["cmd+backspace", "\x1b[127;9u"],
    ["cmd+backspace via modifyOtherKeys", "\x1b[27;9;127~"],
    ["ctrl+backspace", "\x1b[127;5u"],
  ])("%s deletes the current line", (_name, bytes) => {
    expect(typedThen(bytes, "first\nsecond line")).toBe("first");
  });
});

describe("Windows console backspace bytes", () => {
  it("knows which runtimes turn on VT input", () => {
    expect(windowsConsoleInput("linux", { node: "22.0.0" })).toBeUndefined();
    expect(windowsConsoleInput("win32", { node: "22.16.0" })).toBe("legacy");
    expect(windowsConsoleInput("win32", { node: "22.17.0" })).toBe("vt");
    expect(windowsConsoleInput("win32", { node: "23.11.0" })).toBe("legacy");
    expect(windowsConsoleInput("win32", { node: "24.2.0" })).toBe("vt");
    expect(windowsConsoleInput("win32", { node: "24.3.0", bun: "1.2.22" })).toBe("legacy");
    expect(windowsConsoleInput("win32", { node: "24.3.0", bun: "1.3.0" })).toBe("vt");
  });

  it("maps both console modes to the same chords", () => {
    expect(chords("\x7f\b\x1b\x7f", { windowsConsole: "vt" })).toEqual(["backspace", "ctrl+backspace", "alt+backspace"]);
    expect(chords("\b\x7f\x1b\b", { windowsConsole: "legacy" })).toEqual(["backspace", "ctrl+backspace", "alt+backspace"]);
    expect(chords("\b")).toEqual(["ctrl+h"]);
  });

  it("deletes the line while drafting and still toggles tasks on an empty composer", () => {
    h = createHarness();
    const [event] = new RawDecoder({ windowsConsole: "vt" }).push("\b");
    const seen: string[] = [];
    h.wiring.actions.handle = (action) => { seen.push(action); };
    h.wiring.composer.setText("draft");
    h.wiring.router.handle(event!);
    expect(h.wiring.composer.text).toBe("");
    expect(seen).toEqual([]);
    h.wiring.router.handle(event!);
    expect(seen).toEqual(["app.toggle-plan"]);
  });
});

describe("kitty keyboard keys keep their legacy meaning", () => {
  it.each([
    ["\x1b[27u", "escape"], ["\x1b[99;5u", "ctrl+c"], ["\x1b[104;5u", "ctrl+h"], ["\x1b[9;2u", "shift+tab"],
    ["\x1b[13;2u", "shift+enter"], ["\x1b[45:95;6u", "ctrl+_"], ["\x1b[93;5u", "ctrl+]"], ["\x1b[1089::99;5u", "ctrl+c"],
    ["\x1b[57414u", "enter"], ["\x1b[57419u", "up"],
  ])("%j decodes to %s", (bytes, chord) => {
    expect(chords(bytes)).toEqual([chord]);
  });

  it("types keypad digits and shifted spaces but never private-use codes", () => {
    expect(typedThen("\x1b[57400u\x1b[57413u\x1b[32;2u\x1b[57428u", "n")).toBe("n1+ ");
  });
});

describe("keyboard protocol negotiation", () => {
  function session(kittyKeyboard: boolean) {
    const writes: string[] = [];
    let listener: (chunk: string) => void = () => {};
    const received: string[] = [];
    const stdin = { isTTY: true, on: (_event: "data", next: (chunk: string) => void) => { listener = next; }, off() {} };
    const terminal = createTerminalSession({
      kittyKeyboard, mouse: false, stdin: stdin as never, stdout: { write: (chunk) => writes.push(chunk) },
      proc: { on() {}, off() {} },
    });
    terminal.enter();
    terminal.attachInput((chunk) => received.push(chunk));
    return { terminal, writes, received, send: (chunk: string) => listener(chunk) };
  }

  it("turns the protocol on only after the terminal answers and always turns it off", () => {
    const view = session(true);
    expect(view.writes).toContain(KITTY_KEYBOARD_QUERY);
    expect(view.writes).not.toContain(KITTY_KEYBOARD_ON);
    view.send("\x1b[?");
    view.send("0u");
    view.send("\x1b[?0u");
    expect(view.writes.filter((write) => write === KITTY_KEYBOARD_ON)).toHaveLength(1);
    view.terminal.leave();
    expect(view.writes.filter((write) => write === KITTY_KEYBOARD_OFF)).toHaveLength(1);
  });

  it("leaves silent and unlisted terminals in legacy mode", () => {
    const silent = session(true);
    silent.send("abc");
    silent.terminal.leave();
    expect(silent.writes).not.toContain(KITTY_KEYBOARD_ON);
    expect(silent.writes).not.toContain(KITTY_KEYBOARD_OFF);
    expect(silent.received).toEqual(["abc"]);
    expect(session(false).writes).not.toContain(KITTY_KEYBOARD_QUERY);
  });
});
