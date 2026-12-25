import { describe, expect, it } from "vitest";
import { describeJsoncError, parseJsonc, parseJsoncConfig } from "../../src/mcp/jsonc.js";

const CONFIG = `{
  // servers clai starts
  "servers": {
    "docs": { "command": "docs", "args": ["--url", "http://x/*y*/,]"], "env": { "A": "\\"q\\\\" }, },
  },
  /* unused */ "n": [1, -2.5e3, true, false, null, {}, [],],
}
`;

function parses(text: string): boolean {
  try {
    parseJsonc(text);
    return true;
  } catch {
    return false;
  }
}

describe("MCP config text", () => {
  it("keeps strings intact while ignoring comments, trailing commas and a byte order mark", () => {
    const expected = {
      servers: { docs: { command: "docs", args: ["--url", "http://x/*y*/,]"], env: { A: "\"q\\" } } },
      n: [1, -2500, true, false, null, {}, []],
    };
    expect(parseJsonc(CONFIG)).toEqual(expected);
    expect(parseJsonc(`\uFEFF${CONFIG}`)).toEqual(expected);
    expect(describeJsoncError(CONFIG)).toBeUndefined();
  });

  it.each(["", "  \n", "\uFEFF", "// nothing here yet\n"])("reads an empty config %j as having no servers", (text) => {
    expect(parseJsoncConfig(text)).toEqual({});
  });

  it.each([
    ['{\n  "a": 1\n  "b": 2\n}', "line 3, column 3: expected a comma or closing bracket"],
    ['{ "a": 1 ', "line 1, column 10: expected a comma or closing bracket"],
    ["{ a: 1 }", "line 1, column 3: expected a name in double quotes or }"],
    ['{ "a" 1 }', "line 1, column 7: expected a colon"],
    ['{ "a": nope }', "line 1, column 8: expected a value"],
    ["{}\n{}", "line 2, column 1: expected the end of the file"],
    ['/* one\ntwo */ { "a": [1 2] }', "line 2, column 18: expected a comma or closing bracket"],
  ])("locates the mistake in %j", (text, message) => {
    expect(describeJsoncError(text)).toBe(message);
  });

  it("agrees with the parser for every single-character edit", () => {
    for (let index = 0; index < CONFIG.length; index += 1) {
      const removed = CONFIG.slice(0, index) + CONFIG.slice(index + 1);
      expect(describeJsoncError(removed) === undefined, removed).toBe(parses(removed));
      for (const extra of ['"', "}", "]", "{", ",", ":", "0", "\\", "/", "x"]) {
        const inserted = CONFIG.slice(0, index) + extra + CONFIG.slice(index);
        expect(describeJsoncError(inserted) === undefined, inserted).toBe(parses(inserted));
      }
    }
  });
});
