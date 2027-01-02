import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { findingsIndex, runFindingsTool } from "../../src/agent/turn/tool-execution/findings.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findingDetails, findingTitle } from "../../src/store/finding-record.js";
import { forgetPrivateFindings, loadFindings, onFindingsSaved, saveFinding } from "../../src/store/findings.js";
import { sessionDirPath } from "../../src/store/history/session-paths.js";
import { removeSessionStore } from "../../src/store/history/session-store.js";
import * as config from "../../src/store/config.js";

let dir: string;
const session = "sample/session";
const base = { title: "Bookings", cvss: 5.6, impact: "Recorded impact", evidence: "report 1", impactLevel: "moderate", trivial: false };
const add = (title: string, fields: Record<string, unknown> = {}) => saveFinding(session, "findings.add", { ...base, title, ...fields });
const titles = async () => (await loadFindings(session)).entries.map(entry => entry.title);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "clai-findings-"));
  vi.stubEnv("CLAI_HISTORY_DIR", dir);
});

afterEach(async () => {
  forgetPrivateFindings();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it("serializes concurrent writes and ranks severity, impact, payout, triviality, then score", async () => {
  await Promise.all([
    add("easy", { trivial: true }), add("normal"), add("major", { impactLevel: "major" }),
    add("critical", { cvss: 9 }), add("higher", { cvss: 6.9 }), add("reward", { payout: 300 }),
  ]);
  expect(await titles()).toEqual(["critical", "major", "reward", "higher", "normal", "easy"]);
  const { entries, revision } = await loadFindings(session);
  expect(revision).toBe(6);
  expect(findingTitle(entries[4]!)).toBe("normal [MEDIUM 5.6]");
  expect(findingDetails(entries[2]!)).toContain("Payout: 300");
  expect(new Set(entries.map(entry => entry.id)).size).toBe(6);
});

it("supports one-based insertion, stable IDs and explicit order across detail-only edits", async () => {
  await add("a");
  await add("b", { position: 1 });
  expect(await titles()).toEqual(["b", "a"]);
  await saveFinding(session, "findings.move", { id: "f2", position: 2 });
  await saveFinding(session, "findings.update", { id: "f1", description: "detail", title: "edited" });
  expect(await titles()).toEqual(["edited", "b"]);
  await saveFinding(session, "findings.update", { id: "f2", cvss: 8.2 });
  expect(await titles()).toEqual(["b", "edited"]);
  expect((await loadFindings(session)).entries[1]).toMatchObject({ description: "detail", evidence: "report 1", id: "f1" });
});

it("refuses malformed changes, missing evidence and duplicate records without writes", async () => {
  const { board } = await add("One");
  for (const fields of [{ title: "one" }, { id: "f1" }, { cvss: 10.1 }, { cvss: 5.68 }, { position: 3 }, { evidence: " " }, { payout: -1 }]) {
    await expect(add("two", fields)).rejects.toThrow();
  }
  await expect(saveFinding(session, "findings.move", { id: "f1", title: "change", position: 1 })).rejects.toThrow();
  await expect(saveFinding(session, "findings.update", { id: "f3", trivial: true })).rejects.toThrow();
  expect(await loadFindings(session)).toEqual(board);
});

it("recovers the latest durable edit and refuses to overwrite two broken copies", async () => {
  await add("one");
  const { board } = await add("two");
  const path = join(sessionDirPath(session), "findings.json");
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o077).toBe(0);
  await writeFile(path, (await readFile(path, "utf8")).replace("two", "bad"));
  expect(await loadFindings(session)).toEqual(board);
  await writeFile(join(sessionDirPath(session), "findings.backup.json"), "{");
  await expect(add("three")).rejects.toThrow("Cannot recover");
  expect(await readFile(path, "utf8")).toContain("bad");
});

it("isolates sessions, sanitizes control codes, and follows history removal", async () => {
  await add("\u001b[31mone\nentry");
  expect(await titles()).toEqual(["one entry"]);
  expect((await loadFindings("other")).entries).toEqual([]);
  await removeSessionStore(session);
  expect(await titles()).toEqual([]);
});

it("keeps private edits in memory without creating a directory", async () => {
  vi.spyOn(config, "getConfig").mockReturnValue({ ...config.getConfig(), privateMode: true });
  await add("private");
  expect(await titles()).toEqual(["private"]);
  await expect(stat(sessionDirPath(session))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps --no-history isolated from persisted findings even with the same session ID", async () => {
  const record = await saveFinding(session, "findings.add", base, true);
  expect(record.warning).toContain("memory only");
  await expect(stat(sessionDirPath(session))).rejects.toMatchObject({ code: "ENOENT" });
  await add("disk");
  expect(await titles()).toEqual(["disk"]);
  expect(await loadFindings(session, true)).toEqual(record.board);
  forgetPrivateFindings(session);
  expect((await loadFindings(session, true)).entries).toHaveLength(0);
});

it("does not report a failed edit or skip other views when one subscriber throws", async () => {
  const observer = vi.fn();
  const removeBad = onFindingsSaved(() => { throw new Error("detached"); });
  const removeGood = onFindingsSaved(observer);
  try {
    const { board } = await add("one");
    expect(observer).toHaveBeenCalledWith(board, false);
    expect(await loadFindings(session)).toEqual(board);
  } finally {
    removeBad();
    removeGood();
  }
});

it("persists categories and promotes a pending observation only when its evidence is complete", async () => {
  const observation = { title: "Waiting", category: "needs_work", evidence: "Awaiting sign-off" };
  await saveFinding(session, "findings.add", observation);
  await saveFinding(session, "findings.add", { ...observation, title: "Closed", category: "no_impact" });
  await add("Small", { trivial: true, payout: 0 });
  const board = await loadFindings(session);
  expect(board.entries.map(entry => entry.category)).toEqual(["ready", "needs_work", "no_impact"]);
  expect(board.entries[1]).toMatchObject({ id: "f1", cvss: null, impact: null, trivial: null });
  expect(findingTitle(board.entries[1]!)).toBe("Waiting");
  expect(await findingsIndex(session)).toContain("ready: 1, needs_work: 1, no_impact: 1");
  await expect(saveFinding(session, "findings.move", { id: "f2", position: 1 })).rejects.toThrow(/within no_impact/);
  await expect(saveFinding(session, "findings.update", { id: "f1", category: "ready" })).rejects.toThrow(/CVSS/);
  for (const fields of [{ category: "unknown" }, { duplicateRisk: "certain" }, { easyToFind: "yes" }]) {
    await expect(add("Invalid", fields)).rejects.toThrow();
  }
  expect(await loadFindings(session)).toEqual(board);
  const result = await runFindingsTool(session, { name: "findings.update", args: { id: "f1", ...base, category: "ready" } });
  expect(result.output).toContain("#1/3 F01 [ready]");
  expect((await loadFindings(session)).entries[0]).toMatchObject({ id: "f1", category: "ready" });
});

it("upgrades a checksummed legacy finding without requiring a new field on disk", async () => {
  await add("First");
  const path = join(sessionDirPath(session), "findings.json");
  const payload = JSON.stringify({ version: 1, sessionId: session, revision: 3, entries: [{ id: "f1", ...base }] });
  await writeFile(path, JSON.stringify({ payload, checksum: createHash("sha256").update(payload).digest("hex") }));
  expect((await loadFindings(session)).entries[0]).toMatchObject({ category: "ready", title: base.title });
  await saveFinding(session, "findings.update", { id: "f1", description: "New detail" });
  const file = JSON.parse(await readFile(path, "utf8"));
  expect(JSON.parse(file.payload).entries[0]).toMatchObject({ category: "ready", description: "New detail" });
});

it("lowers easy, high-duplicate and zero-payout records without filtering them or losing pagination", async () => {
  await add("Duplicate", { duplicateRisk: "high", cvss: 9 });
  await add("Easy", { easyToFind: true, cvss: 8 });
  await add("Unpaid", { payout: 0 });
  await add("Preferred", { duplicateRisk: "low" });
  expect(await titles()).toEqual(["Preferred", "Duplicate", "Easy", "Unpaid"]);
  for (let n = 1; n <= 26; n++) {
    await saveFinding(session, "findings.add", { title: `Item ${n}`, category: "needs_work", evidence: "Open" }, true);
  }
  const list = (offset: number) => runFindingsTool(session, { name: "findings.list", args: { offset } }, true);
  expect((await list(0)).output).toContain("nextOffset: 25");
  expect((await list(25)).output).toBe("26. F26 [needs_work] Item 26");
});

it("sorts legacy findings files that predate category fields on load", async () => {
  const legacySession = "legacy/sort-order";
  const dirPath = sessionDirPath(legacySession);
  await mkdir(dirPath, { recursive: true });
  const legacy = [
    { id: "f1", title: "Low legacy", cvss: 2, impact: "Limited", evidence: "e1", impactLevel: "limited", trivial: true, description: "" },
    { id: "f2", title: "High legacy", cvss: 9.1, impact: "Severe", evidence: "e2", impactLevel: "severe", trivial: false, description: "" },
  ];
  const payload = JSON.stringify({ version: 1, sessionId: legacySession, revision: 1, entries: legacy });
  const raw = JSON.stringify({ payload, checksum: createHash("sha256").update(payload).digest("hex") });
  await writeFile(join(dirPath, "findings.json"), raw, "utf8");
  const board = await loadFindings(legacySession);
  expect(board.entries.map(entry => entry.title)).toEqual(["High legacy", "Low legacy"]);
  expect(board.entries.every(entry => entry.category === "ready")).toBe(true);
});

it("returns a stable finding number apart from rank, accepts it as an id and never repeats it in the title", async () => {
  const tool = (name: string, args: Record<string, unknown>) => runFindingsTool(session, { name, args });
  const saved = await tool("findings.add", { ...base, title: "[F01] Bookings" });
  expect(saved.output).toBe("#1/1 F01 [ready] Bookings [MEDIUM 5.6]");
  expect((await tool("findings.add", { ...base, title: "Admin", cvss: 8 })).output).toContain("#1/2 F02 [ready] Admin");
  expect((await tool("findings.list", {})).output).toContain("2. F01 [ready] Bookings");
  expect((await tool("findings.update", { id: "f01", title: "F01: Booking conflict" })).output).toContain("#2/2 F01 [ready] Booking conflict");
  expect((await tool("findings.move", { id: "F01", position: 1 })).output).toContain("#1/2 F01 [ready]");
  expect((await tool("findings.list", { id: "F01" })).output).toContain("F01 [ready] Booking conflict");
  expect((await tool("findings.list", { id: "f1" })).output).toContain("Evidence: report 1");
  expect((await tool("findings.add", { ...base, title: "Booking conflict" })).output).toContain("already recorded as F01");
  expect(await tool("findings.update", { id: "F-01", title: "Worker file" })).toMatchObject({ ok: false });
  expect((await loadFindings(session)).entries.map(entry => entry.id)).toEqual(["f1", "f2"]);
});
