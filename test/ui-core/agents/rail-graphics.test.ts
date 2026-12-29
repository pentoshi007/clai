import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { AgentTab } from "../../../src/ui-core/agents/agent-views.js";
import { createRailGraphics } from "../../../src/ui-core/agents/rail-graphics.js";
import { themeFor } from "../../../src/ui-core/rendering/theme.js";

const tab: AgentTab = { id: "child-1", label: "sub-1", shortLabel: "1", tone: "done", active: false, closable: true };

function setup() {
  const sent: string[] = [];
  return { sent, graphics: createRailGraphics(themeFor("dark"), (data) => sent.push(data)) };
}

function decode(upload: string) {
  const parts = [...upload.matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g)];
  const keys = Object.fromEntries(parts[0]![1]!.split(",").map((pair) => pair.split("=")));
  return { keys, pixels: inflateSync(Buffer.from(parts.map((part) => part[2]).join(""), "base64")) };
}

describe("rail graphics", () => {
  it("uploads a picture once and places it with placeholder cells", () => {
    const { graphics, sent } = setup();
    const image = graphics.label(tab);
    expect(graphics.label(tab)).toBe(image);
    expect(sent).toHaveLength(1);
    const { keys, pixels } = decode(sent[0]!);
    expect(keys).toMatchObject({ a: "T", U: "1", q: "2", f: "32", o: "z", c: "3", r: String(image.cells.length) });
    expect(Number.parseInt(image.color.slice(1), 16)).toBe(Number(keys.i));
    expect(pixels).toHaveLength(Number(keys.s) * Number(keys.v) * 4);
    for (const row of image.cells) expect([...row].filter((char) => char === "\u{10EEEE}")).toHaveLength(3);
    expect(image.cells[1]).toContain("\u{10EEEE}\u030D\u0305");
  });

  it("uses a new picture when the tab changes how it looks", () => {
    const { graphics } = setup();
    const colors = [
      graphics.label(tab),
      graphics.label({ ...tab, active: true }),
      graphics.label({ ...tab, tone: "failed" }),
      graphics.label({ ...tab, label: "sub-2" }),
      graphics.close(tab),
    ].map((image) => image.color);
    expect(new Set(colors).size).toBe(colors.length);
  });

  it("keeps the image id stable and uploads again for a new screen", () => {
    const first = setup();
    const second = setup();
    expect(second.graphics.close(tab).color).toBe(first.graphics.close(tab).color);
    expect(second.sent).toHaveLength(1);
  });

  it("can write every label a tab can have", () => {
    const { graphics } = setup();
    for (const label of ["main", "sub-1234567890"]) expect(graphics.label({ ...tab, label }).cells.length).toBeGreaterThan(0);
  });
});
