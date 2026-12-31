import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendJsonlLine, ensurePrivateDir, readSafeFile, readSafeJson, writeAtomicJson, writeAtomicText } from "../../src/agent/subagents/atomic-store.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clai-atomic-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("atomic store", () => {
  it("writes, overwrites and reads JSON and text atomically", () => {
    const dir = tempDir();
    const json = join(dir, "state.json");
    writeAtomicJson(json, { schemaVersion: 1, value: "first" });
    expect(readSafeJson(json, 1024, (value): value is { schemaVersion: number; value: string } => typeof value === "object" && value !== null)).toEqual({ schemaVersion: 1, value: "first" });
    writeAtomicJson(json, { schemaVersion: 1, value: "second" });
    expect(JSON.parse(readFileSync(json, "utf8"))).toEqual({ schemaVersion: 1, value: "second" });
    const text = join(dir, "report.md");
    writeAtomicText(text, "Status: complete");
    expect(readSafeFile(text, 1024)).toBe("Status: complete");
  });

  it("rejects symlinked directories and files", () => {
    const dir = tempDir();
    const target = join(dir, "real");
    ensurePrivateDir(target);
    const link = join(dir, "link");
    symlinkSync(target, link);
    expect(() => ensurePrivateDir(link)).toThrow(/Unsafe directory/);
    const secret = join(dir, "secret.txt");
    writeFileSync(secret, "secret");
    const fileLink = join(dir, "alias.txt");
    symlinkSync(secret, fileLink);
    expect(readSafeFile(fileLink, 1024)).toBeUndefined();
    expect(() => appendJsonlLine(fileLink, { a: 1 })).toThrow();
  });

  it("refuses oversized reads and invalid JSON", () => {
    const dir = tempDir();
    const path = join(dir, "big.txt");
    writeAtomicText(path, "x".repeat(2048));
    expect(readSafeFile(path, 1024)).toBeUndefined();
    const bad = join(dir, "bad.json");
    writeAtomicText(bad, "{not json");
    expect(readSafeJson(bad, 1024, (value): value is unknown => true)).toBeUndefined();
  });

  it("appends JSONL lines and keeps the existing target intact when a write fails", () => {
    const dir = tempDir();
    const path = join(dir, "events.jsonl");
    appendJsonlLine(path, { kind: "first" });
    appendJsonlLine(path, { kind: "second" });
    expect(readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual([{ kind: "first" }, { kind: "second" }]);
    const target = join(dir, "state.json");
    writeAtomicJson(target, { ok: true });
    const blocked = join(dir, "state.json", "nested.json");
    expect(() => writeAtomicJson(blocked, { ok: false })).toThrow();
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ ok: true });
  });
});
