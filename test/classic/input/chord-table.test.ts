import { describe, expect, it } from "vitest";
import { ActionRouter } from "../../../src/ui-core/actions/action-router.js";
import { defaultKeymap } from "../../../src/ui-core/actions/keymap.js";
import { chordFromKey } from "../../../src/classic/input/chord-from-key.js";
import type { KeyEvent } from "../../../src/classic/input/key-event.js";
import { RawDecoder } from "../../../src/classic/input/raw-decoder.js";
import { chordFromKeyEvent } from "../../../src/tui-v2/input/chord-from-opentui-key.js";

const NAMED_SEQUENCES: Readonly<Record<string, string>> = {
  enter: "\r",
  tab: "\t",
  escape: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  home: "\x1b[H",
  end: "\x1b[F",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
  insert: "\x1b[2~",
  delete: "\x1b[3~",
};

const CSI_U_CODES: Readonly<Record<string, number>> = {
  enter: 13,
  tab: 9,
  escape: 27,
  space: 32,
  backspace: 127,
};

const FUNCTION_KEY_CODES: Readonly<Record<string, number>> = {
  f5: 15,
  f6: 17,
  f7: 18,
  f8: 19,
  f9: 20,
  f10: 21,
  f11: 23,
  f12: 24,
};

const FUNCTION_KEY_SS3: Readonly<Record<string, string>> = {
  f1: "P",
  f2: "Q",
  f3: "R",
  f4: "S",
};

function modifierMask(mods: ReadonlySet<string>): number {
  let mask = 1;
  if (mods.has("shift")) mask += 1;
  if (mods.has("alt")) mask += 2;
  if (mods.has("ctrl")) mask += 4;
  if (mods.has("meta")) mask += 8;
  return mask;
}

function csiU(key: string, mods: ReadonlySet<string>): string {
  const code = CSI_U_CODES[key] ?? key.codePointAt(0);
  return `\x1b[${code};${modifierMask(mods)}u`;
}

function functionKey(key: string, mods: ReadonlySet<string>): string {
  const ss3 = FUNCTION_KEY_SS3[key];
  if (ss3 !== undefined) {
    return mods.size === 0 ? `\x1bO${ss3}` : `\x1b[1;${modifierMask(mods)}${ss3}`;
  }
  const code = FUNCTION_KEY_CODES[key] as number;
  return mods.size === 0 ? `\x1b[${code}~` : `\x1b[${code};${modifierMask(mods)}~`;
}

export function bytesForChord(chord: string): string {
  const parts = chord.split("+");
  const key = parts[parts.length - 1] as string;
  const mods = new Set(parts.slice(0, -1));
  const isLetter = key.length === 1 && key >= "a" && key <= "z";
  if (/^f([1-9]|1[0-2])$/.test(key)) return functionKey(key, mods);

  if (mods.size === 0) {
    if (NAMED_SEQUENCES[key]) return NAMED_SEQUENCES[key] as string;
    return key;
  }
  if (mods.size === 1 && mods.has("shift")) {
    if (key === "tab") return "\x1b[Z";
    if (isLetter) return key.toUpperCase();
    return csiU(key, mods);
  }
  if (chord === "ctrl+i") return "\x1b[105;5u";
  if (mods.size === 1 && mods.has("ctrl") && isLetter) {
    return String.fromCharCode((key.codePointAt(0) as number) - 0x60);
  }
  if (mods.size === 1 && mods.has("alt")) {
    if (key === "enter") return "\x1b\r";
    if (key === "tab") return "\x1b\t";
    if (NAMED_SEQUENCES[key]?.startsWith("\x1b[")) return `\x1b${NAMED_SEQUENCES[key]}`;
    return `\x1b${key}`;
  }
  const named = NAMED_SEQUENCES[key];
  if (named?.startsWith("\x1b[")) {
    const rest = named.slice(2);
    const mask = modifierMask(mods);
    return rest.endsWith("~")
      ? `\x1b[${rest.slice(0, -1)};${mask}~`
      : `\x1b[1;${mask}${rest}`;
  }
  return csiU(key, mods);
}

function decodeOne(bytes: string): KeyEvent {
  const decoder = new RawDecoder();
  const events = [...decoder.push(bytes), ...decoder.flush()];
  const keys = events.flatMap((event) => (event.type === "key" ? [event.key] : []));
  expect(keys, `expected exactly one key event for ${JSON.stringify(bytes)}`).toHaveLength(1);
  return keys[0] as KeyEvent;
}

const uniqueChords = [...new Set(defaultKeymap.map((binding) => binding.chord))].sort();

describe("every defaultKeymap chord has a decoder path", () => {
  it("covers every binding in the keymap", () => {
    expect(uniqueChords.length).toBeGreaterThan(30);
  });

  for (const chord of uniqueChords) {
    it(`decodes bytes for ${chord}`, () => {
      expect(chordFromKey(decodeOne(bytesForChord(chord)))).toBe(chord);
    });
  }
});

describe("every (chord, context) binding resolves to its action", () => {
  const router = new ActionRouter();
  for (const binding of defaultKeymap) {
    it(`${binding.context}:${binding.chord} -> ${binding.action}`, () => {
      const chord = chordFromKey(decodeOne(bytesForChord(binding.chord)));
      expect(router.resolve(chord, binding.context)).toBe(binding.action);
    });
  }
});

describe("Ctrl+I identity toggle stays distinct from Tab", () => {
  it("keeps legacy 0x09 and CSI-u Tab as tab, and CSI-u 105;5u as ctrl+i", () => {
    expect(chordFromKey(decodeOne("\t"))).toBe("tab");
    expect(chordFromKey(decodeOne("\x1b[9u"))).toBe("tab");
    expect(chordFromKey(decodeOne("\x1b[105;5u"))).toBe("ctrl+i");
    expect(chordFromKey(decodeOne("\x1b[17~"))).toBe("f6");
  });

  it("maps OpenTUI's disambiguated Ctrl+I and Tab events identically", () => {
    expect(chordFromKeyEvent({ name: "i", ctrl: true, source: "kitty" })).toBe("ctrl+i");
    expect(chordFromKeyEvent({ name: "tab", source: "kitty" })).toBe("tab");
    expect(chordFromKeyEvent({ name: "f6" })).toBe("f6");
  });
});

describe("chordFromKey normalisation", () => {
  const key = (over: Partial<KeyEvent>): KeyEvent => ({
    name: "a",
    ctrl: false,
    alt: false,
    shift: false,
    meta: false,
    text: "",
    ...over,
  });

  it("orders modifiers ctrl+alt+shift+meta", () => {
    expect(
      chordFromKey(key({ name: "a", ctrl: true, alt: true, shift: true, meta: true })),
    ).toBe("ctrl+alt+shift+meta+a");
  });

  it("maps return and kpenter to enter", () => {
    expect(chordFromKey(key({ name: "return" }))).toBe("enter");
    expect(chordFromKey(key({ name: "kpenter" }))).toBe("enter");
  });

  it("maps linefeed to ctrl+j and backtab to shift+tab", () => {
    expect(chordFromKey(key({ name: "linefeed" }))).toBe("ctrl+j");
    expect(chordFromKey(key({ name: "backtab" }))).toBe("shift+tab");
  });

  it("treats an uppercase name as shift", () => {
    expect(chordFromKey(key({ name: "A" }))).toBe("shift+a");
  });

  it("lowercases the key name", () => {
    expect(chordFromKey(key({ name: "PageUp" }))).toBe("pageup");
  });
});

describe("Ctrl+R transcript search routing", () => {
  const router = new ActionRouter(defaultKeymap);

  function decode(bytes: string): string {
    const decoder = new RawDecoder();
    const event = [...decoder.push(bytes), ...decoder.flush()].find((entry) => entry.type === "key");
    if (event?.type !== "key") throw new Error(`no key decoded for ${JSON.stringify(bytes)}`);
    return chordFromKey(event.key);
  }

  it("decodes Ctrl+R from legacy, kitty and modifyOtherKeys terminals", () => {
    expect(decode("\x12")).toBe("ctrl+r");
    expect(decode("\x1b[114;5u")).toBe("ctrl+r");
    expect(decode("\x1b[27;5;114~")).toBe("ctrl+r");
  });

  it("decodes Ctrl+R from non-Latin keyboard layouts through the base layout key", () => {
    expect(decode("\x1b[1082::114;5u")).toBe("ctrl+r");
    expect(decode("\x1b[961::114;5u")).toBe("ctrl+r");
    expect(decode("\x1b[1082::114u")).toBe("к");
  });

  it("opens transcript search from every non-modal focus", () => {
    for (const context of ["composer", "transcript", "plan"] as const) {
      expect(router.resolve("ctrl+r", context), context).toBe("transcript.search");
    }
    expect(router.resolve("ctrl+r", "pager")).toBe("pager.search");
    expect(router.resolve("ctrl+r", "picker")).toBeUndefined();
  });
});
