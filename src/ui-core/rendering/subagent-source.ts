import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { parseSubagentActivityHeader, unescapeSubagentActivityLine } from "../../agent/subagents/activity-framing.js";
import type { SubagentManager } from "../../agent/subagents/manager.js";
import type { SubagentEvent, SubagentRun } from "../../agent/subagents/types.js";
import {
  DEFAULT_ARTIFACT_PAGE_BYTES,
  type ArtifactPage,
  type ArtifactPagerSource,
  type PagerContextLimit,
  type PagerContextUsage,
} from "./artifact-pager-source.js";
import { subagentContextLimit } from "../../agent/subagents/context-limit.js";
import { subagentDurationLabel } from "./duration.js";
import {
  buildSubagentFeed,
  compactSubagentResult,
  subagentFeedEntries,
  subagentFeedText,
  type SubagentFeed,
  type SubagentFeedEntry,
} from "./subagent-feed.js";
import { formatFsReadSection, parseFsReadSections } from "../../tools/fs/read-sections.js";

export const isLiveSubagentRun = (run: SubagentRun): boolean => run.status === "running" || run.status === "stopping";

export function subagentAwaitsIntegration(run: SubagentRun): boolean {
  if (run.mode !== "implement" || isLiveSubagentRun(run) || run.workspace?.isolation !== "worktree") return false;
  return !run.integration || run.integration.status === "held" || run.integration.status === "conflict";
}

export function subagentRunTags(run: SubagentRun): readonly string[] {
  if (run.mode !== "implement") return [];
  const integration = run.integration;
  const count = (value: number, noun: string): string => `${value} ${noun}${value === 1 ? "" : "s"}`;
  if (isLiveSubagentRun(run)) return ["implement", run.workspace?.isolation === "worktree" ? "isolated" : run.workspace ? "in place" : "preparing"];
  if (subagentAwaitsIntegration(run)) {
    return ["implement", integration?.status === "conflict" ? `conflict in ${count(integration.conflicts?.length ?? 0, "file")}` : "changes held", "/subagents apply|discard"];
  }
  if (!integration) return ["implement"];
  const files = count(integration.files.length, "file");
  const label = {
    applied: integration.markers?.length ? `merged ${files} · ${count(integration.markers.length, "conflict marker file")}` : `merged ${files}`,
    none: "no changes",
    discarded: "discarded",
    direct: `edited ${files} in place`,
    failed: "integration failed",
    held: "changes held",
    conflict: "conflict",
  }[integration.status];
  return ["implement", label];
}

export function subagentsBarVisible(runs: readonly SubagentRun[]): boolean {
  return runs.some((run) => run.status === "paused" || isLiveSubagentRun(run) || !run.resultAcknowledged || subagentAwaitsIntegration(run));
}

export function orderSubagentRuns(runs: readonly SubagentRun[]): readonly SubagentRun[] {
  const live = runs.filter(isLiveSubagentRun);
  const settled = runs.filter((run) => !isLiveSubagentRun(run)).sort((a, b) => b.updatedAt - a.updatedAt);
  return [...live, ...settled];
}

export function formatSubagentRun(run: SubagentRun, now = Date.now()): string {
  return subagentFeedText(buildSubagentFeed(run, subagentFeedEntries(run), now));
}

export function watchSubagents(
  manager: Pick<SubagentManager, "subscribe">,
  onChange: () => void,
  live?: () => boolean,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;
  const syncClock = (): void => {
    if (live?.()) {
      if (clock !== undefined) return;
      clock = setInterval(() => {
        syncClock();
        if (clock !== undefined) onChange();
      }, 1000);
      clock.unref?.();
    } else if (clock !== undefined) {
      clearInterval(clock);
      clock = undefined;
    }
  };
  const unsubscribe = manager.subscribe(() => {
    syncClock();
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      onChange();
    }, 75);
    timer.unref?.();
  });
  syncClock();
  return () => {
    unsubscribe();
    if (timer) clearTimeout(timer);
    if (clock !== undefined) clearInterval(clock);
    timer = undefined;
    clock = undefined;
  };
}

function compactActivityEvent(event: SubagentEvent): SubagentEvent {
  const result = event.kind === "tool" ? /^(Success|Error):\s*/.exec(event.text) : null;
  if (!result) return event;
  const reads = parseFsReadSections(event.text.slice(result[0].length));
  if (reads.length === 0) return compactSubagentResult(event);
  return {
    ...event,
    text: [`${result[1]}:`, ...reads.map((read) => formatFsReadSection({
      ...read,
      body: read.ok ? "" : read.body.split("\n")[0] ?? "read failed",
    }))].join("\n"),
  };
}

class SubagentActivityHistory {
  private path: string | undefined;
  private identity: string | undefined;
  private offset = 0;
  private decoder = new StringDecoder("utf8");
  private remainder = "";
  private record: { sequence: number; kind: SubagentEvent["kind"]; escaped: boolean; lines: string[] } | undefined;
  private current: SubagentEvent | undefined;
  private previousBlank = true;
  private attempt = 0;
  private sequence = -1;
  private readonly liveEvents = new Map<number, SubagentEvent>();
  private readonly events = new Map<number, SubagentEvent>();
  private revision = 0;

  get version(): number { return this.revision; }

  private reset(path?: string): void {
    this.path = path;
    this.identity = undefined;
    this.offset = 0;
    this.decoder = new StringDecoder("utf8");
    this.remainder = "";
    this.record = undefined;
    this.current = undefined;
    this.previousBlank = true;
    this.attempt = 0;
    this.sequence = -1;
    this.events.clear();
    this.revision += 1;
  }

  private snapshotRecord(): SubagentEvent | undefined {
    if (!this.record) return undefined;
    return compactActivityEvent({
      sequence: this.record.sequence,
      kind: this.record.kind,
      text: this.record.lines.join("\n").trimEnd(),
      timestamp: 0,
    });
  }

  private accept(line: string): void {
    const header = parseSubagentActivityHeader(line);
    const attempt = header?.attempt ?? 0;
    const sequence = header?.sequence ?? 0;
    const knownAssistant = header?.kind === "assistant" &&
      (this.events.get(sequence)?.kind === "assistant" || this.record?.sequence === sequence && this.record.kind === "assistant");
    const boundary = header && this.previousBlank && Number.isSafeInteger(attempt) && attempt > 0 && attempt >= this.attempt &&
      Number.isSafeInteger(sequence) && sequence >= 0 && (sequence > this.sequence || knownAssistant);
    if (boundary) {
      const previous = this.snapshotRecord();
      if (previous) this.events.set(previous.sequence, previous);
      this.record = { sequence, kind: header.kind, escaped: header.escaped, lines: [] };
      this.attempt = attempt;
      this.sequence = Math.max(this.sequence, sequence);
    } else if (this.record) {
      this.record.lines.push(this.record.escaped ? unescapeSubagentActivityLine(line) : line);
    }
    this.previousBlank = line === "";
  }

  async read(path: string | undefined): Promise<void> {
    if (!path) return;
    if (path !== this.path) this.reset(path);
    let handle;
    const previousOffset = this.offset;
    const previousRevision = this.revision;
    try { handle = await open(path, "r"); } catch { return; }
    try {
      const info = await handle.stat();
      const identity = `${info.dev}:${info.ino}`;
      if (!info.isFile()) return;
      if ((this.identity !== undefined && this.identity !== identity) || info.size < this.offset) this.reset(path);
      this.identity = identity;
      if (info.size === this.offset) return;
      const buffer = Buffer.allocUnsafe(64 * 1024);
      while (this.offset < info.size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - this.offset), this.offset);
        if (bytesRead === 0) break;
        this.offset += bytesRead;
        const chunk = this.remainder + this.decoder.write(buffer.subarray(0, bytesRead));
        let start = 0;
        let end = chunk.indexOf("\n");
        while (end >= 0) {
          this.accept(chunk.slice(start, end).replace(/\r$/, ""));
          start = end + 1;
          end = chunk.indexOf("\n", start);
        }
        this.remainder = chunk.slice(start);
      }
    } catch {
    } finally {
      if (this.offset !== previousOffset || this.revision !== previousRevision) {
        this.current = this.snapshotRecord();
        this.revision += 1;
      }
      await handle.close();
    }
  }

  merge(live: readonly SubagentEvent[]): readonly SubagentEvent[] {
    for (const event of live) {
      const compact = compactActivityEvent(event);
      const previous = this.liveEvents.get(event.sequence);
      if (!previous || compact.text.length >= previous.text.length) this.liveEvents.set(event.sequence, compact);
    }
    const merged = new Map(this.events);
    if (this.current) merged.set(this.current.sequence, this.current);
    for (const event of this.liveEvents.values()) {
      const persisted = merged.get(event.sequence);
      if (persisted && persisted.text.startsWith(event.text)) this.liveEvents.delete(event.sequence);
      else if (!persisted || event.text.length >= persisted.text.length) merged.set(event.sequence, event);
    }
    return [...merged.values()].sort((a, b) => a.sequence - b.sequence);
  }

  dispose(): void {
    this.reset();
    this.liveEvents.clear();
  }
}

export function subagentContextUsage(run: SubagentRun): PagerContextUsage {
  const provider = run.activeProvider ?? run.provider;
  const model = run.activeModel ?? run.model;
  return {
    tokens: run.contextTokens ?? 0,
    limit: subagentContextLimit(provider, model, run.contextLimitTokens),
    custom: run.contextLimitTokens !== undefined,
  };
}

function subagentContextLimitControl(
  manager: Pick<SubagentManager, "get"> & Partial<Pick<SubagentManager, "setContextLimit">>,
  id: string,
): PagerContextLimit | undefined {
  const setContextLimit = manager.setContextLimit?.bind(manager);
  if (!setContextLimit) return undefined;
  return {
    usage() {
      const run = manager.get(id);
      return run ? subagentContextUsage(run) : undefined;
    },
    set(limit) {
      setContextLimit(id, limit);
    },
  };
}

export function createSubagentPagerSource(
  manager: Pick<SubagentManager, "get" | "subscribe"> & Partial<Pick<SubagentManager, "activityPath" | "setContextLimit">>,
  id: string,
  pageBytes = DEFAULT_ARTIFACT_PAGE_BYTES,
): ArtifactPagerSource {
  const path = `memory://subagent/${id}`;
  const history = new SubagentActivityHistory();
  let disposed = false;
  let text = "";
  let data = Buffer.alloc(0);
  let feed: SubagentFeed | undefined;
  let previous: { readonly text: string; readonly feed: SubagentFeed | undefined } | undefined;
  let snapshot: SubagentRun | undefined;
  let duration: string | undefined;
  let historyVersion = -1;
  let entries: readonly SubagentFeedEntry[] = [];
  let reading: Promise<void> | undefined;
  const watchers = new Set<() => void>();
  const assertOpen = (): void => {
    if (disposed) throw new Error("subagent pager source is disposed");
  };
  const active = async (): Promise<void> => {
    assertOpen();
    if (!reading) {
      reading = history.read(manager.activityPath?.(id)).finally(() => { reading = undefined; });
    }
    await reading;
    if (disposed) history.dispose();
    assertOpen();
    const run = manager.get(id);
    const now = Date.now();
    const nextDuration = run ? subagentDurationLabel(run, now) : undefined;
    if (run === snapshot && history.version === historyVersion && nextDuration === duration) return;
    if (run !== snapshot || history.version !== historyVersion) {
      entries = run ? subagentFeedEntries(run, history.merge(run.events)) : [];
    }
    snapshot = run;
    duration = nextDuration;
    historyVersion = history.version;
    previous = { text, feed };
    feed = run ? buildSubagentFeed(run, entries, now) : undefined;
    text = feed ? subagentFeedText(feed) : "This subagent is no longer available.";
    data = Buffer.from(text, "utf8");
  };
  const page = (): ArtifactPage => ({
    body: text,
    offset: 0,
    nextOffset: data.length,
    totalBytes: data.length,
    pageNumber: 1,
    pageCount: 1,
  });
  const readPage = async (): Promise<ArtifactPage> => {
    await active();
    return page();
  };
  return {
    path,
    pageBytes,
    layout: "continuous",
    readPage,
    readTail: readPage,
    contextLimit: subagentContextLimitControl(manager, id),
    async readAll() {
      await active();
      return text;
    },
    async search(query, offset = 0, reverse = false) {
      await active();
      const needle = Buffer.from(query, "utf8");
      const from = reverse && offset === 0 ? data.length : Math.max(0, Math.min(offset, data.length));
      const index = reverse ? data.lastIndexOf(needle, Math.max(0, from - 1)) : data.indexOf(needle, from);
      return index < 0 ? undefined : page();
    },
    subagentFeed(body) {
      if (body === text) return feed;
      return body === previous?.text ? previous.feed : undefined;
    },
    isGrowing() {
      if (disposed) return false;
      const status = manager.get(id)?.status;
      return status === "running" || status === "stopping";
    },
    watch(onChange) {
      if (disposed) return () => undefined;
      let observed = manager.get(id);
      let observedDuration = observed ? subagentDurationLabel(observed, Date.now()) : undefined;
      const stop = watchSubagents(manager, () => {
        const next = manager.get(id);
        const nextDuration = next ? subagentDurationLabel(next, Date.now()) : undefined;
        if (next === observed && nextDuration === observedDuration) return;
        observed = next;
        observedDuration = nextDuration;
        onChange();
      }, () => {
        const run = manager.get(id);
        return run !== undefined && isLiveSubagentRun(run);
      });
      const cleanup = (): void => {
        stop();
        watchers.delete(cleanup);
      };
      watchers.add(cleanup);
      return cleanup;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of watchers) cleanup();
      history.dispose();
      text = "";
      data = Buffer.alloc(0);
      feed = undefined;
      previous = undefined;
      snapshot = undefined;
      duration = undefined;
      entries = [];
    },
  };
}
