import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ToolCall, ToolResult } from "../../types.js";
import { isReadOnlyShellCall } from "../../tools/read-only-shell.js";
import { normalizeOperationArgs } from "../outcomes.js";
import { excerpt } from "./diagnostics.js";
import type { SubagentCheckpoint } from "./types.js";

const READ_MEMORY = 96;
const HIT_MEMORY = 512;
const POINTER_CHARS = 200;
const REUSE = "Use the prior evidence. Read a matching file:line or a missing range only if needed; otherwise report.";
const EXTENSION_FILTER = /(\s--(?:include|exclude|glob|iglob)=)\*\.(?=[\w.-]+(?:\s|$))/g;
const NUMBERED_HIT = /^.+?:[1-9]\d*:/;
const CONTENT_READS: ReadonlySet<string> = new Set(["fs.read", "pdf.read", "image.view", "image.ocr", "web.fetch", "skill.load"]);
const CONTENT = "content:";

export type ReadIdentity = { key: string; searchRoot?: string; simpleSearch?: boolean };

function sortedKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, sortedKeys)).digest("hex").slice(0, 32);
}

function searchIdentity(call: ToolCall): ReadIdentity | undefined {
  const { command, cwd } = call.args;
  if (typeof command !== "string" || typeof cwd !== "string") return;
  const cd = /^cd (\/[\w./-]*)\s*&&\s*/.exec(command);
  const searchRoot = cd ? resolve(cd[1]!) : cwd;
  const search = command.slice(cd?.[0].length ?? 0);
  if (!/^(?:grep|rg|egrep|fgrep)\s/.test(search)) return;
  const inspectionShape = search.replace(EXTENSION_FILTER, "$1_.");
  if (!isReadOnlyShellCall({ name: call.name, args: { ...call.args, command: inspectionShape } })) return;
  const normalized = search.replace(/^grep\s+-([Erin]+)(?=\s)/, (_, flags: string) => `grep -${[...flags].sort().join("")}`);
  return { key: digest([call.name, searchRoot, normalized]), searchRoot, simpleSearch: !/[;&|\n]/.test(search) };
}

export function researchReadIdentity(call: ToolCall): ReadIdentity | undefined {
  if (call.name === "shell.exec") return searchIdentity(call);
  const { timeoutMs: _timeout, ...args } = normalizeOperationArgs(call.name, call.args);
  return { key: `${CONTENT_READS.has(call.name) ? CONTENT : ""}${digest([call.name, args])}` };
}

function pathOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return value && typeof value === "object" && "path" in value && typeof value.path === "string" ? value.path : undefined;
}

function readPaths(args: ToolCall["args"]): string[] {
  const listed = [args.path, ...(Array.isArray(args.paths) ? args.paths : []), ...(Array.isArray(args.files) ? args.files : [])];
  return listed.map(pathOf).filter((path): path is string => Boolean(path));
}

async function fileVersion(path: string): Promise<string> {
  const stats = await stat(path, { bigint: true }).catch(() => undefined);
  return stats ? `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}` : "missing";
}

export async function versionedReadIdentity(call: ToolCall): Promise<ReadIdentity | undefined> {
  const identity = researchReadIdentity(call);
  const paths = identity?.key.startsWith(CONTENT) ? readPaths(call.args) : [];
  if (!identity || !paths.length) return identity;
  const versions = await Promise.all(paths.map(fileVersion));
  return { ...identity, key: `${CONTENT}${digest([identity.key, versions])}` };
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, capacity: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > capacity) map.delete(map.keys().next().value!);
}

function scopedResult(result: ToolResult, simpleSearch?: boolean): ToolResult {
  if (result.ok || !simpleSearch || result.exitCode !== 1 || result.runFailure) return result;
  const empty = /^(?:\s*|\(no output\)|Tool shell\.exec failed \(exit=1\) without textual output\.)$/i.test(result.output);
  return empty ? { ...result, ok: true, output: "No matches for this search in its specified scope." } : result;
}

export class ResearchEvidence {
  private readonly reads: Map<string, string>;
  private readonly hits: Map<string, true>;
  private readonly refreshed = new Set<string>();

  constructor(saved?: SubagentCheckpoint["research"]) {
    this.reads = new Map(saved?.reads);
    this.hits = new Map(saved?.hits.map((key) => [key, true]));
  }

  reuse(read: ReadIdentity | undefined): ToolResult | undefined {
    if (!read) return;
    const prior = this.reads.get(read.key);
    if (prior === undefined) return;
    return { ok: true, suppressedRepeat: true, output: `Reused earlier read; not run again. ${REUSE}\nPrior excerpt: ${prior}` };
  }

  observe(read: ReadIdentity | undefined, result: ToolResult): ToolResult {
    if (!read) return result;
    const observed = scopedResult(result, read.simpleSearch);
    if (!observed.ok || observed.partial || observed.runFailure) return observed;
    if (!read.searchRoot) return this.retain(read.key, observed);
    const lines = [...new Set(observed.output.trim().split(/\r?\n/))];
    const hits = lines.filter((line) => NUMBERED_HIT.test(line));
    if (!hits.length) return this.retain(read.key, observed);
    if (hits.length !== lines.length) return observed;
    const added = this.newHits(read.searchRoot, hits);
    if (added.length === hits.length) return this.retain(read.key, observed);
    if (added.length) return this.retain(read.key, { ...observed, output: `New matching lines (earlier hits omitted):\n${added.join("\n")}` }, added[0]);
    const prior = excerpt(hits[0]!, POINTER_CHARS);
    return this.retain(read.key, { ...observed, suppressedRepeat: true, output: `These hits were already returned. ${REUSE}\nPrior hit: ${prior}` }, prior);
  }

  private retain(key: string, result: ToolResult, pointer = result.output): ToolResult {
    remember(this.reads, key, excerpt(pointer.trim(), POINTER_CHARS) || "(no output)", READ_MEMORY);
    return result;
  }

  private newHits(root: string, lines: string[]): string[] {
    return lines.filter((line) => {
      const key = digest([root, line]);
      const fresh = !this.hits.has(key);
      remember(this.hits, key, true, HIT_MEMORY);
      return fresh;
    });
  }

  compacted(): void {
    for (const key of this.reads.keys()) {
      if (!key.startsWith(CONTENT) || this.refreshed.has(key)) continue;
      this.reads.delete(key);
      this.refreshed.add(key);
    }
  }

  checkpoint(): NonNullable<SubagentCheckpoint["research"]> {
    return { reads: [...this.reads], hits: [...this.hits.keys()] };
  }
}
