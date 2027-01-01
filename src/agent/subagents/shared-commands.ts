import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { gitExecutable } from "../../os/git-executable.js";
import { fileKey } from "../../tools/fs.js";
import { fileVersions } from "../../tools/fs/file-versions.js";
import type { ChangeJournal } from "./change-journal.js";
import type { ClaimPorts } from "./claims.js";
import { capturedChange, captureShellChanges, isRegularFileChange } from "./shell-capture.js";
import { acquireVerificationLane, laneHolder, laneNotice } from "./verification-lane.js";
import type { RawChange } from "./workspace.js";
import { gitToplevel } from "./workspace-git.js";

const LISTED_PATHS = 20;
const NOT_JOURNALED = "Shell edits are not journaled here, so discard cannot revert them. Prefer the fs tools.";
const NEVER_ABORTED = new AbortController().signal;

export type CapturedVia = "shell" | "mcp";

export interface SharedCommandsInput {
  readonly root: string;
  readonly title: string;
  readonly writer?: string | undefined;
  readonly journal?: ChangeJournal | undefined;
  readonly claims?: ClaimPorts | undefined;
  readonly notify: (text: string) => void;
  readonly slowMs?: number | undefined;
}

export interface SharedCommandOutcome<T> {
  readonly result: T;
  readonly note?: string;
}

type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

interface Attribution {
  readonly mine: string[];
  readonly others: Map<string, string[]>;
  readonly foreign: Map<string, string[]>;
  readonly unrecorded: Map<string, string[]>;
}

interface Window {
  readonly from: bigint;
  readonly to: bigint;
}

const settle = <T>(work: () => Promise<T>): Promise<Settled<T>> =>
  work().then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

function unwrap<T>(settled: Settled<T>): T {
  if (!settled.ok) throw settled.error;
  return settled.value;
}

const outcome = <T>(result: T, note: string | undefined): SharedCommandOutcome<T> => note ? { result, note } : { result };

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

function listed(prefix: string, paths: readonly string[], suffix = "."): string {
  const more = paths.length > LISTED_PATHS ? ` and ${paths.length - LISTED_PATHS} more` : "";
  return `${prefix}: ${paths.slice(0, LISTED_PATHS).join(", ")}${more}${suffix}`;
}

function append(groups: Map<string, string[]>, key: string, path: string): void {
  groups.set(key, [...groups.get(key) ?? [], path]);
}

const broadRoot = (root: string): boolean => dirname(root) === root || fileKey(root) === fileKey(homedir());

async function captureJournal(root: string, journal: ChangeJournal | undefined): Promise<ChangeJournal | undefined> {
  if (!journal || !gitExecutable() || broadRoot(root)) return undefined;
  const top = await gitToplevel(root);
  return top !== undefined && fileKey(top) === fileKey(root) ? journal : undefined;
}

function attributionNotes({ mine, others, foreign, unrecorded }: Attribution): string[] {
  return [
    ...(mine.length ? [listed("Changed by this command", mine)] : []),
    ...[...others].map(([writer, paths]) => listed(`Also changed by ${writer} during this command`, paths)),
    ...[...foreign].map(([title, paths]) => listed("Not yours", paths, ` (owned by "${title}"). Recorded for review; tell the parent with main.send.`)),
    ...[...unrecorded].map(([reason, paths]) => listed("Not recorded for revert", paths, ` (${reason}).`)),
  ];
}

export class SharedCommands {
  private capturing: Promise<ChangeJournal | undefined> | undefined;
  private disabled = false;
  private toldNotJournaled = false;

  constructor(private readonly input: SharedCommandsInput) {}

  async run<T>(label: string, via: CapturedVia, work: () => Promise<T>, signal: AbortSignal = NEVER_ABORTED): Promise<SharedCommandOutcome<T>> {
    const { root, title, notify } = this.input;
    const release = await acquireVerificationLane(root, laneHolder(title, label), signal, (holder) => notify(laneNotice(holder)));
    try {
      if (this.disabled) return { result: await work() };
      const journal = await (this.capturing ??= captureJournal(root, this.input.journal));
      if (!journal) return outcome(await work(), this.notJournaled(via));
      return await this.captured(journal, via, work, signal);
    } finally {
      release();
    }
  }

  private notJournaled(via: CapturedVia): string | undefined {
    if (via !== "shell" || this.toldNotJournaled) return undefined;
    this.toldNotJournaled = true;
    return NOT_JOURNALED;
  }

  private async captured<T>(journal: ChangeJournal, via: CapturedVia, work: () => Promise<T>, signal: AbortSignal): Promise<SharedCommandOutcome<T>> {
    const { root, slowMs } = this.input;
    const from = process.hrtime.bigint();
    const capture = await captureShellChanges({ root, run: () => settle(work), signal, ...(slowMs === undefined ? {} : { slowMs }) });
    const window = { from, to: process.hrtime.bigint() };
    if (capture.disabled) this.disabled = true;
    const attribution = capture.changes ? await this.record(journal, capture.changes, via, window) : undefined;
    const notes = [capture.disabled, capture.unrecorded, ...(attribution ? attributionNotes(attribution) : []), journal.takeNotice()];
    const note = notes.filter((line): line is string => line !== undefined).join("\n");
    return outcome(unwrap(capture.result), note || undefined);
  }

  private async record(journal: ChangeJournal, changes: readonly RawChange[], via: CapturedVia, window: Window): Promise<Attribution> {
    const attribution: Attribution = { mine: [], others: new Map(), foreign: new Map(), unrecorded: new Map() };
    for (const change of changes) {
      const absolute = join(this.input.root, change.path);
      const other = fileVersions.writtenBetween(fileKey(absolute), window.from, window.to, this.input.writer ?? "");
      if (other) append(attribution.others, other, change.path);
      else await this.journalChange(journal, change, via, attribution);
    }
    await this.claim(attribution.mine.map((path) => join(this.input.root, path)));
    return attribution;
  }

  private async journalChange(journal: ChangeJournal, change: RawChange, via: CapturedVia, attribution: Attribution): Promise<void> {
    const { root, claims, writer } = this.input;
    const absolute = join(root, change.path);
    const owner = claims?.ownerOf(absolute);
    if (owner) append(attribution.foreign, owner.title, change.path);
    else attribution.mine.push(change.path);
    if (writer) fileVersions.noteWrite(fileKey(absolute), writer);
    if (!isRegularFileChange(change)) return;
    try {
      await journal.recordCaptured(via, await capturedChange(root, change, owner !== undefined));
    } catch (error) {
      append(attribution.unrecorded, errorText(error), change.path);
    }
  }

  private async claim(paths: readonly string[]): Promise<void> {
    const { claims } = this.input;
    if (!claims) return;
    const claimable: string[] = [];
    for (const path of paths) {
      if ((await claims.check([path], "fs.write")).ok) claimable.push(path);
    }
    if (claimable.length) await claims.grant(claimable, "fs.write");
  }
}
