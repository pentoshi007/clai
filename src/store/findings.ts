import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getConfig } from "./config.js";
import { replaceSessionFile } from "./history/session-log.js";
import { sessionDirPath } from "./history/session-paths.js";
import { withSessionLock } from "./history/session-store.js";
import { editFindings, findingPriority, parseFinding, type Findings } from "./finding-record.js";

const primary = "findings.json";
const mirror = "findings.backup.json";
const ephemeral = new Map<string, Findings>();

function checksum(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function serialize(board: Findings): string {
  const payload = JSON.stringify({ version: 1, ...board });
  return JSON.stringify({ payload, checksum: checksum(payload) });
}

function decode(sessionId: string, raw: string): Findings {
  const envelope: { payload: string; checksum: string } = JSON.parse(raw);
  if (checksum(envelope.payload) !== envelope.checksum) throw new Error("Invalid checksum");
  const data: Findings & { version: number } = JSON.parse(envelope.payload);
  if (data.version !== 1 || data.sessionId !== sessionId || !Number.isSafeInteger(data.revision) || data.revision < 1) {
    throw new Error("Invalid findings record");
  }
  const ids = new Set(data.entries.map(entry => entry.id));
  const legacyOrder = data.entries.some(entry => (entry as { category?: unknown }).category === undefined);
  const entries = data.entries.map((entry, i) => {
    if (!ids.has(`f${i + 1}`)) throw new Error("Invalid finding id");
    return parseFinding(entry.id, { ...entry });
  });
  if (legacyOrder) entries.sort(findingPriority);
  return { sessionId, revision: data.revision, entries };
}

async function readCopy(sessionId: string, name: string): Promise<Findings | "corrupt" | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(sessionDirPath(sessionId), name), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return decode(sessionId, raw);
  } catch {
    return "corrupt";
  }
}

function empty(sessionId: string): Findings {
  return { sessionId, revision: 0, entries: [] };
}

async function readStored(sessionId: string): Promise<Findings> {
  const current = await readCopy(sessionId, primary);
  if (current && current !== "corrupt") return current;
  const backup = await readCopy(sessionId, mirror);
  if (backup && backup !== "corrupt") return backup;
  if (!current && !backup) return empty(sessionId);
  throw new Error("Cannot recover session findings. Both files were left untouched.");
}

export function loadFindings(sessionId: string, noHistory = false): Promise<Findings> {
  if (noHistory || getConfig().privateMode) return Promise.resolve(ephemeral.get(sessionId) ?? empty(sessionId));
  return readStored(sessionId);
}

export function forgetPrivateFindings(sessionId?: string): void {
  if (sessionId) ephemeral.delete(sessionId);
  else ephemeral.clear();
}

type FindingsListener = (board: Findings, memoryOnly: boolean) => void;
const listeners = new Set<FindingsListener>();

export function onFindingsSaved(listener: FindingsListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function saveFinding(sessionId: string, action: string, args: Record<string, unknown>, noHistory = false) {
  if (!sessionId.trim()) throw new Error("Missing session id.");
  const memoryOnly = noHistory || Boolean(getConfig().privateMode);
  const saved = await commitFinding(sessionId, action, args, memoryOnly);
  for (const listener of listeners) {
    try {
      listener(saved.board, memoryOnly);
    } catch {}
  }
  return saved;
}

async function commitFinding(sessionId: string, action: string, args: Record<string, unknown>, memoryOnly: boolean): Promise<{ board: Findings; warning?: string }> {
  if (memoryOnly) {
    const board = editFindings(ephemeral.get(sessionId) ?? empty(sessionId), action, args);
    ephemeral.set(sessionId, board);
    return { board, warning: "Private session: memory only." };
  }
  return withSessionLock(sessionId, async () => {
    const board = editFindings(await readStored(sessionId), action, args);
    const data = serialize(board);
    await replaceSessionFile(sessionId, primary, data);
    try {
      await replaceSessionFile(sessionId, mirror, data);
      return { board };
    } catch {
      return { board, warning: "Saved; recovery copy could not be refreshed." };
    }
  });
}
