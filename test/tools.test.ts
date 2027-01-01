import { afterEach, describe, expect, it } from "vitest";

import { shellExec } from "../src/tools/shell.js";
import { toolRegistry_SHELL_1 } from "../src/tools/handlers/shell-1.js";
import { fsRead } from "../src/tools/fs.js";
import { existsSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("fs.read — size caps (secret-path gate removed)", () => {
  it("does not hard-refuse ~/.ssh (pentest freeness)", async () => {
    // May fail with ENOENT if the file is missing — must not throw "secret path".
    try {
      await fsRead("~/.ssh/id_rsa");
    } catch (err) {
      expect(String(err)).not.toMatch(/secret path/i);
    }
  });

  it("truncates large files at maxBytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clai-fsread-"));
    const path = join(dir, "big.txt");
    writeFileSync(path, "x".repeat(10_000));
    const result = await fsRead(path, { maxBytes: 100 });
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    // Hard maxBytes still caps payload; header may precede the body.
    expect(result.output).toContain("x".repeat(100));
    expect(result.output).not.toContain("x".repeat(101));
    expect(result.output).toMatch(/truncated/i);
  });
});

describe("fs.read — directory entry caps (secret-path gate removed)", () => {
  it("does not hard-refuse listing ~/.ssh", async () => {
    try {
      await fsRead("~/.ssh");
    } catch (err) {
      expect(String(err)).not.toMatch(/secret path/i);
    }
  });

  it("includes hidden entries in a deterministic listing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clai-directory-read-hidden-"));
    writeFileSync(join(dir, "visible.txt"), "visible");
    writeFileSync(join(dir, ".hidden.txt"), "hidden");

    const result = await fsRead(dir);

    expect(result.ok).toBe(true);
    expect(result.output).toContain("2 entries (1 hidden included)");
    expect(result.output).toContain("file .hidden.txt [hidden]");
    expect(result.output).toContain("file visible.txt");
    expect(result.output.indexOf(".hidden.txt")).toBeLessThan(
      result.output.indexOf("visible.txt"),
    );
  });

  it("truncates large directories at maxEntries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clai-directory-read-"));
    for (let i = 0; i < 20; i += 1) {
      writeFileSync(join(dir, `f${i}.txt`), "x");
    }
    mkdirSync(join(dir, "sub"));
    const result = await fsRead(dir, { limit: 5 });
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.output).toMatch(/entries omitted/);
  });
});

describe("shellExec live output", () => {
  it("streams chunks via onOutput before the promise resolves", async () => {
    const chunks: string[] = [];
    const result = await shellExec({
      command: "echo hello && echo world",
      onOutput: (chunk) => chunks.push(chunk),
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(true);
    // At least one chunk should have arrived live, not just at the end.
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.join("")).toContain("hello");
    expect(chunks.join("")).toContain("world");
  });

  it("reports stderr through the same onOutput stream channel", async () => {
    const events: Array<{ stream: string; text: string }> = [];
    const result = await shellExec({
      command: "echo oops 1>&2",
      onOutput: (chunk, stream) => events.push({ stream, text: chunk }),
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(true);
    expect(
      events.some((e) => e.stream === "stderr" && e.text.includes("oops")),
    ).toBe(true);
  });

  it.skipIf(process.platform === "win32" || !existsSync("/bin/bash"))("runs commands in /bin/bash when it is installed", async () => {
    const result = await shellExec({
      command: "echo $0; [[ 1 == 1 ]] && diff <(echo a) <(echo a) && echo {x,y}",
      timeoutMs: 5_000,
    });

    expect(result.ok).toBe(true);
    expect(result.output).toContain("/bin/bash");
    expect(result.output).toContain("x y");
  });

  it("passes the tool run environment to foreground shell.exec", async () => {
    const command = process.platform === "win32" ? "echo %CLAI_PROBE%" : 'echo "$CLAI_PROBE"';
    const result = await toolRegistry_SHELL_1["shell.exec"]!({ command, timeoutMs: 5_000 }, { env: { CLAI_PROBE: "from-run-options" } });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("from-run-options");
  });
});
