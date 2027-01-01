import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { safeCwd } from "../../os/cwd.js";
import type { RuntimeView } from "../../session-runtime/types.js";
import { getSession, type HistoryRecord, type HistorySummary } from "../../store/history.js";
import { isUiOnlyTranscriptItem } from "../state/transcript-types.js";

function canonicalDirectory(path: string): string | undefined {
  if (!path || !isAbsolute(path)) return undefined;
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function currentDirectoryMatcher() {
  const cwd = safeCwd();
  const canonical = canonicalDirectory(cwd) ?? cwd;
  const matches = new Map([[cwd, true], [canonical, true]]);
  return (path: string): boolean => {
    if (!matches.has(path)) matches.set(path, canonicalDirectory(path) === canonical);
    return matches.get(path)!;
  };
}

function lastActivity(runtime: RuntimeView, saved: HistorySummary | undefined): string {
  if (!saved) return runtime.updatedAt;
  if (runtime.busy && runtime.updatedAt > saved.updatedAt) return runtime.updatedAt;
  return saved.updatedAt;
}

function newestLiveSession(
  runtimes: readonly RuntimeView[],
  summaries: readonly HistorySummary[],
  here: (path: string) => boolean,
) {
  const local = runtimes.filter((runtime) => !runtime.empty && runtime.phase === "running" && here(runtime.cwd));
  if (!local.length) return undefined;
  const saved = new Map(summaries.map((summary) => [summary.id, summary]));
  let newest: { id: string; updatedAt: string } | undefined;
  for (const runtime of local) {
    const summary = saved.get(runtime.sessionId);
    if (summary && !here(summary.cwd)) continue;
    const updatedAt = lastActivity(runtime, summary);
    if (!newest || updatedAt > newest.updatedAt) newest = { id: runtime.sessionId, updatedAt };
  }
  return newest;
}

function hasConversation(record: HistoryRecord): boolean {
  return record.messages.length > 0 || Boolean(record.transcript?.some((item) => !isUiOnlyTranscriptItem(item)));
}

export async function latestDirectorySession(
  summaries: readonly HistorySummary[],
  runtimes: readonly RuntimeView[] = [],
): Promise<{ id: string; record?: HistoryRecord } | undefined> {
  const here = currentDirectoryMatcher();
  const live = newestLiveSession(runtimes, summaries, here);
  const hosted = new Set(runtimes.map((runtime) => runtime.sessionId));
  const eligible = (summary: HistorySummary) => !hosted.has(summary.id) &&
    (summary.messageCount > 0 || summary.itemCount > 0) && here(summary.cwd);
  let unreadable: string | undefined;
  for (const summary of summaries) {
    if (live && live.updatedAt >= summary.updatedAt) break;
    if (!eligible(summary)) continue;
    const record = await getSession(summary.id).catch(() => undefined);
    if (!record) unreadable = summary.id;
    else if (here(record.cwd) && hasConversation(record)) return { id: record.id, record };
  }
  if (live) return { id: live.id };
  if (unreadable) throw new Error(`session ${unreadable} could not be read`);
  return undefined;
}
