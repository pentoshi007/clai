import { mkdir, readdir, rename, stat, appendFile, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fixOwner, handlePermissionError } from '../os/permissions.js';
import { redactSecrets } from '../llm/provider.js';
import { acquireStorageWriteLock } from './history/jsonl-lock.js';
import { getGlobalArtifactDir, getLogsDirRoot } from './paths.js';
import { getSessionWorkspaceParent } from './session-workspace.js';

const logsDir = getLogsDirRoot();
const maxLogBytes = 10 * 1024 * 1024;
let pendingWrite = Promise.resolve();

function today(): string {
  return new Date().toISOString().slice(0, 10).replaceAll('-', '');
}

export function getLogPath(): string {
  return join(logsDir, `clai-${today()}.log`);
}

async function nextArchivePath(path: string): Promise<string> {
  const prefix = `${basename(path)}.`;
  let highest = 0;
  for (const name of await readdir(logsDir)) {
    if (!name.toLowerCase().startsWith(prefix)) continue;
    const suffix = Number(name.slice(prefix.length));
    if (Number.isSafeInteger(suffix)) highest = Math.max(highest, suffix);
  }
  return `${path}.${highest + 1}`;
}

async function rotateIfNeeded(path: string): Promise<void> {
  try {
    if ((await stat(path)).size < maxLogBytes) return;
    const archive = await nextArchivePath(path);
    await rename(path, archive);
    await fixOwner(archive);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error)) throw error;
    if (error.code === 'ENOENT') return;
    if (error.code !== 'EPERM' && error.code !== 'EBUSY' && error.code !== 'EACCES') throw error;
    console.warn(`clai: audit rotation deferred (${error.code}); appending to current log`);
  }
}

function queueAuditOperation<T>(operation: () => Promise<T>): Promise<T> {
  const run = pendingWrite.then(async () => {
    const release = await acquireStorageWriteLock(join(logsDir, '.audit-rotation.lock'), 'audit log');
    try {
      return await operation();
    } finally {
      await release();
    }
  }).catch(handlePermissionError);
  pendingWrite = run.then(() => undefined, () => console.warn('clai: audit log operation failed'));
  return run;
}

export function auditLog(event: string, payload: unknown = {}): Promise<void> {
  return queueAuditOperation(async () => {
    const path = getLogPath();
    await rotateIfNeeded(path);
    const entry = redactSecrets(JSON.stringify({ at: new Date().toISOString(), event, payload }));
    await appendFile(path, `${entry}\n`, 'utf8');
    await fixOwner(path);
  });
}

export function clearAuditLogs(): Promise<{ removed: number }> {
  return queueAuditOperation(removeAuditFiles);
}

async function removeAuditFiles(): Promise<{ removed: number }> {
  const entries = await readdir(logsDir).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.startsWith('clai-')) continue;
    try {
      await rm(join(logsDir, entry), { force: true });
      removed += 1;
    } catch {
    }
  }
  return { removed };
}

export function getLogsDir(): string {
  return logsDir;
}

const ARTIFACT_CLEANUP_CONCURRENCY = 64;

async function forEachArtifactEntry(
  entries: readonly string[],
  run: (entry: string) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(ARTIFACT_CLEANUP_CONCURRENCY, entries.length) },
    async () => {
      while (next < entries.length) {
        const entry = entries[next];
        next += 1;
        if (entry !== undefined) await run(entry);
      }
    },
  );
  await Promise.all(workers);
}

export async function clearArtifacts(): Promise<{ removed: number }> {
  let removed = 0;

  const globalDir = getGlobalArtifactDir();
  if (existsSync(globalDir)) {
    const entries = await readdir(globalDir).catch(() => []);
    await forEachArtifactEntry(entries, async (entry) => {
      try {
        await rm(join(globalDir, entry), { force: true, recursive: true });
        removed += 1;
      } catch {
      }
    });
  }

  const sessionsParent = getSessionWorkspaceParent();
  if (existsSync(sessionsParent)) {
    const sessionFolders = await readdir(sessionsParent).catch(() => []);
    await forEachArtifactEntry(sessionFolders, async (folder) => {
      const tempDir = join(sessionsParent, folder, "temp");
      const entries = await readdir(tempDir).catch(() => []);
      for (const entry of entries) {
        try {
          await rm(join(tempDir, entry), { force: true, recursive: true });
          removed += 1;
        } catch {
        }
      }
    });
  }

  return { removed };
}

const diagnosticKeyAllowed = (key: string): boolean =>
  /(?:id|ids|status|state|reason|level|phase|capability|allowed|ok|exitCode|signal|bytes|count|duration|freshness|revision|version|tokens|Tokens|provider|model|dialect|step|protocol)$/i.test(
    key,
  ) ||
  /^(?:estimatedTotalTokens|systemTokens|userTokens|assistantTokens|toolResultTokens|toolSchemaTokens|messageCount|systemMessageCount|userMessageCount|assistantMessageCount|toolMessageCount|constitutionTokens|planTokens|scopeTokens|sessionStateTokens|compactionMemoryTokens|otherSystemTokens|toolDefinitionCount|tool_protocol)$/i.test(
    key,
  );

function diagnosticMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice(0, 100).map(diagnosticMetadata);
  if (!value || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (diagnosticKeyAllowed(key)) output[key] = diagnosticMetadata(child);
  }
  return output;
}

export async function exportDiagnostics(destination: string): Promise<{ path: string; events: number }> {
  const entries = (await readdir(logsDir).catch(() => []))
    .filter((name) => name.startsWith("clai-") && name.includes(".log"))
    .sort()
    .slice(-5);
  const events: Array<{ at?: string; event?: string; payload?: unknown }> = [];
  for (const entry of entries) {
    const text = await readFile(join(logsDir, entry), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { at?: string; event?: string; payload?: unknown };
        const row: { at?: string; event?: string; payload?: unknown } = {};
        if (typeof parsed.at === "string") row.at = parsed.at;
        if (typeof parsed.event === "string") row.event = parsed.event;
        if (parsed.payload !== undefined) row.payload = diagnosticMetadata(parsed.payload);
        events.push(row);
      } catch { }
    }
  }
  const report = redactSecrets(JSON.stringify({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    privacy: "metadata-only; prompts, code, commands, secrets, and tool output omitted",
    events: events.slice(-10_000),
  }, null, 2));
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, `${report}\n`, { mode: 0o600 });
  return { path: destination, events: Math.min(events.length, 10_000) };
}
