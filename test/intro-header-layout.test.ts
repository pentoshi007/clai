import chalk from "chalk";
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import { displayWorkdir, renderIntroHeaderLines } from "../src/ui-core/rendering/intro-header.js";

const stripAnsi = (value: string): string =>
  value.replace(/\x1b\[[0-9;]*m/g, "");

const options = {
  version: "1.2.3",
  mode: "agent",
  provider: "openrouter",
  model: "example/model",
  permissions: "default",
  workdir: "~/project",
  variant: "high",
};


/** SGR foreground codes that defer to the terminal palette (30-37, 90-97), skipping 38;5/38;2 operands. */
function paletteCodes(text: string): number[] {
  const found: number[] = [];
  for (const match of text.matchAll(/\x1b\[([0-9;]*)m/g)) {
    const params = match[1]!.split(";").map(Number);
    for (let index = 0; index < params.length; index += 1) {
      const code = params[index]!;
      if (code === 38 || code === 48) {
        index += params[index + 1] === 2 ? 4 : 2;
        continue;
      }
      if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) found.push(code);
    }
  }
  return found;
}

describe("intro header layout", () => {
  it.each([24, 25, 32, 44, 59, 60, 71, 72, 79, 80, 81, 96, 120, 121, 144, 200])(
    "centers every card row with equal outer margins at %s columns",
    (width) => {
      const lines = renderIntroHeaderLines({ ...options, width }).map(stripAnsi);
      const cardRows = lines.filter((line) => /^\s*[╭│╰]/.test(line));
      expect(cardRows.length).toBeGreaterThan(2);
      for (const line of cardRows) {
        const leftMargin = line.length - line.trimStart().length;
        const rightMargin = width - stringWidth(line);
        expect(leftMargin).toBe(2);
        expect(rightMargin).toBe(leftMargin);
      }
    },
  );

  it("colors every card element with exact theme colors instead of the terminal palette", () => {
    const previous = chalk.level;
    chalk.level = 3;
    try {
      const lines = renderIntroHeaderLines({ ...options, width: 120 });
      const joined = lines.join("\n");
      expect(paletteCodes(joined)).toEqual([]);
      const workdir = lines.find((line) => stripAnsi(line).includes("~/project"))!;
      expect(workdir).toMatch(/\x1b\[38;2;[0-9;]+m~\/project/);
      const tagline = lines.find((line) => stripAnsi(line).includes("AI coding agent for the terminal"))!;
      expect(tagline).toContain("\x1b[38;2;");
      const hackerLines = renderIntroHeaderLines({ ...options, width: 120, identity: "hacker" });
      const hackerTagline = hackerLines.find((line) =>
        stripAnsi(line).includes("Autonomous security & pentest agent"),
      )!;
      expect(hackerTagline).toContain("\x1b[38;2;");
    } finally {
      chalk.level = previous;
    }
  });

  it("uses a true half split and includes configured variant data when wide", () => {
    const lines = renderIntroHeaderLines({ ...options, width: 120 }).map(stripAnsi);
    const top = lines.find((line) => line.includes("╭") && line.includes("┬"))!;
    const frame = top.trimStart();
    const divider = frame.indexOf("┬");
    const leftInner = divider - 1;
    const rightInner = frame.length - divider - 2;
    expect(Math.abs(leftInner - rightInner)).toBeLessThanOrEqual(1);
    expect(lines.some((line) => line.includes("effort") && line.includes("high"))).toBe(true);
  });

  it("keeps the narrow fallback inside its width with equal outer borders", () => {
    const width = 44;
    const lines = renderIntroHeaderLines({ ...options, width }).map(stripAnsi);
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(width);
    const top = lines.find((line) => line.includes("╭"))!;
    const bottom = lines.find((line) => line.includes("╰"))!;
    expect(stringWidth(top)).toBe(stringWidth(bottom));
expect(lines.some((line) => line.includes("effo") && line.includes("high"))).toBe(true);
  });

  it("shows effort on its own row instead of repeating it after the model", () => {
    for (const width of [120, 60, 44]) {
      const text = renderIntroHeaderLines({ ...options, width }).map(stripAnsi).join("\n");
      expect(text).not.toContain("(high)");
    }
  });

  it("hides the effort row when reasoning is off", () => {
    for (const width of [120, 44]) {
      const text = renderIntroHeaderLines({ ...options, variant: "off", width }).map(stripAnsi).join("\n");
      expect(text).not.toMatch(/\beff(ort)?\b/);
    }
  });

  it.each([120, 60, 44])("shows the version row from the passed version at %s columns", (width) => {
    const lines = renderIntroHeaderLines({ ...options, width }).map(stripAnsi);
    const versionRow = lines.find((line) => line.includes("1.2.3") && /\bver(sion)?\b/.test(line));
    expect(versionRow, lines.join("\n")).toBeDefined();
  });

  it("keeps the version row when effort is hidden", () => {
    const lines = renderIntroHeaderLines({ ...options, variant: "off", width: 44 }).map(stripAnsi);
    expect(lines.some((line) => line.includes("1.2.3") && /\bver(sion)?\b/.test(line))).toBe(true);
    expect(lines.join("\n")).not.toMatch(/\beff(ort)?\b/);
  });

  it("never labels the model row as mode in the narrow card", () => {
    const lines = renderIntroHeaderLines({ ...options, width: 44 }).map(stripAnsi);
    const modelRow = lines.find((line) => line.includes("example/model"))!;
    expect(modelRow).toMatch(/\bmodel\b/);
    expect(modelRow).not.toMatch(/\bmode\b/);
  });

  it.each([24, 32, 44, 60, 80, 120])("fits mode and permission badges within %s columns", (width) => {
    for (const mode of ["ask", "agent", "plan"]) {
      const lines = renderIntroHeaderLines({ ...options, mode, permissions: "full-access", width }).map(stripAnsi);
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(width);
      const text = lines.join("\n");
      expect(text).toContain(`${mode.toUpperCase()} MODE`);
      expect(text).toContain("FULL-ACCESS");
    }
  });

  it("colors the mode badge per mode", () => {
    const badgeColor = (mode: string): string => {
      const line = renderIntroHeaderLines({ ...options, mode, width: 120 }).find((l) => l.includes(`${mode.toUpperCase()} MODE`))!;
      const before = line.slice(0, line.indexOf(` ${mode.toUpperCase()} MODE`));
      return before.slice(before.lastIndexOf("\x1b[48;"));
    };
    const colors = new Set(["ask", "agent", "plan"].map(badgeColor));
    expect(colors.size).toBe(3);
  });
});

describe("displayWorkdir", () => {
  it("abbreviates the home directory but not sibling paths that share its prefix", () => {
    expect(displayWorkdir("/home/me", "/home/me")).toBe("~");
    expect(displayWorkdir("/home/me/project", "/home/me")).toBe("~/project");
    expect(displayWorkdir("/home/me2/project", "/home/me")).toBe("/home/me2/project");
  });
});
