import { mkdir, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog, clearAuditLogs, getLogPath, getLogsDir } from "../../src/store/logs.js";

const blocked = vi.hoisted(() => ({ rename: "" }));
vi.mock("node:fs/promises", async load => {
  const actual = await load<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async rename(...args: Parameters<typeof actual.rename>) {
      if (blocked.rename) throw Object.assign(new Error("Sharing violation"), { code: blocked.rename });
      return actual.rename(...args);
    },
  };
});

const limit = 10 * 1024 * 1024;

beforeEach(async () => {
  await mkdir(getLogsDir(), { recursive: true });
});

afterEach(async () => {
  blocked.rename = "";
  vi.restoreAllMocks();
  await clearAuditLogs();
});

describe("audit log rotation", () => {
  it("rotates once for simultaneous compaction writes and keeps every event", async () => {
    const path = getLogPath();
    await writeFile(path, "previous");
    await truncate(path, limit);
    const events = Array.from({ length: 24 }, (_, i) => `test.${i}`);
    const results = await Promise.allSettled(events.map(event => auditLog(event)));
    expect(results.filter(result => result.status === "rejected")).toEqual([]);
    expect((await stat(`${path}.1`)).size).toBe(limit);
    expect((await readdir(getLogsDir())).sort()).toEqual([basename(path), `${basename(path)}.1`]);
    const lines = (await readFile(path, "utf8")).trim().split("\n");
    expect(lines.map(line => JSON.parse(line).event)).toEqual(events);
  });

  it("does not overwrite an archive after an earlier one was deleted", async () => {
    const path = getLogPath();
    await writeFile(`${path}.2`, "keep");
    await writeFile(path, "previous");
    await truncate(path, limit);
    await auditLog("agent.turn");
    expect((await stat(`${path}.2`)).size).toBe(4);
    expect((await stat(`${path}.3`)).size).toBe(limit);
  });

  it.each(["EPERM", "EACCES", "EBUSY"])("keeps logging during %s and rotates on the next write", async code => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const path = getLogPath();
    await writeFile(path, "");
    await truncate(path, limit);
    blocked.rename = code;
    await auditLog("while-busy");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(code));
    blocked.rename = "";
    await auditLog("after-release");
    expect((await readFile(`${path}.1`)).subarray(limit).toString()).toContain("while-busy");
    expect(await readFile(path, "utf8")).toContain("after-release");
  });

  it("orders clearing after pending writes and before later events", async () => {
    void auditLog("before-clear");
    const clearing = clearAuditLogs();
    await auditLog("after-clear");
    expect(await clearing).toEqual({ removed: 1 });
    const text = await readFile(getLogPath(), "utf8");
    expect(text).toContain("after-clear");
    expect(text).not.toContain("before-clear");
  });

  it("contains detached write failures but reports awaited errors and recovers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const path = getLogPath();
    await mkdir(path);
    try {
      void auditLog("agent.compact.skip-threshold");
      await expect(auditLog("agent.turn")).rejects.toThrow();
    } finally {
      await rm(path, { recursive: true });
    }
    await auditLog("agent.final");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(await readFile(path, "utf8")).toContain("agent.final");
  });
});
