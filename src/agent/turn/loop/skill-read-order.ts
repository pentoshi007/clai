import { dirname, extname } from "node:path";
import type { ChatMessage, ToolCall } from "../../../types.js";
import type { SkillMeta } from "../../../skills/types.js";
import { normalizeSkillName } from "../../../skills/discover.js";
import { RUNNER_META_TOOL_NAMES } from "../../../tools/definitions.js";
import { parseFsReadInput, type FsReadFileInput } from "../../../tools/fs/read-input.js";
import { liveSkillFiles } from "../../context/compaction-skills.js";
import { latestUserMessage } from "../../context/latest-user-message.js";
import { resolveToolPath } from "../../project-root.js";

export type SkillDirectories = ReadonlyMap<string, SkillMeta>;

type Document = { skill: SkillMeta; file: string; whole: boolean };

function document(input: FsReadFileInput, directories: SkillDirectories): Document | undefined {
  const file = resolveToolPath(input.path);
  if (extname(file).toLowerCase() !== ".md") return undefined;
  const dir = dirname(file);
  const skill = directories.get(dir) ?? directories.get(dirname(dir));
  if (!skill) return undefined;
  return { skill, file, whole: Object.keys(input).length === 1 };
}

function documents(call: ToolCall, directories: SkillDirectories) {
  if (call.name !== "fs.read" || !directories.size) return [];
  const { after: _after, ...args } = call.args;
  const input = parseFsReadInput(args);
  if (!input.ok) return [];
  return input.files.map(file => document(file, directories));
}

function skillRequests(calls: readonly ToolCall[], directories: SkillDirectories) {
  const cores = new Set<ToolCall>();
  const references = new Map<ToolCall, Document[]>();
  const mixed = new Set<ToolCall>();
  const requested: Document[] = [];
  for (const call of calls) {
    if (call.name === "skill.load") cores.add(call);
    const files = documents(call, directories);
    const docs = files.filter(doc => doc !== undefined);
    if (!docs.length) continue;
    requested.push(...docs.filter(doc => doc.whole));
    const refs = docs.filter(doc => doc.file !== doc.skill.file);
    const mixesStages = refs.length > 0 && refs.length !== docs.length;
    if (docs.length !== files.length || mixesStages) mixed.add(call);
    if (refs.length) references.set(call, refs);
    else cores.add(call);
  }
  return { cores, references, mixed, requested };
}

type Requests = ReturnType<typeof skillRequests>;

function missingCore(skill: SkillMeta): string {
  return `Load the full core with skill.load (${skill.name}) before reading its references.`;
}

function readBarrier(call: ToolCall, requests: Requests, live: ReadonlySet<string>): string | undefined {
  if (requests.mixed.has(call)) return "Read skill cores, references and ordinary files in separate rounds.";
  if (requests.cores.has(call)) return undefined;
  if (requests.cores.size) return "Review the skill core first, then request the applicable references before other work.";
  const docs = requests.references.get(call);
  if (!docs) return "Review the requested skill references before other work.";
  const missing = docs.find(doc => !live.has(doc.skill.file));
  return missing && missingCore(missing.skill);
}

export class SkillReadOrder {
  private readonly required = new Map<string, SkillMeta>();
  private prompt: string | undefined;
  private memory: ChatMessage["compaction"];
  private verified = false;

  constructor(readonly directories: SkillDirectories, selected: readonly string[] = []) {
    for (const name of selected) this.requireCore(name);
  }

  private requireCore(name: unknown): void {
    if (typeof name !== "string") return;
    const normalized = normalizeSkillName(name);
    const skill = [...this.directories.values()].find(entry => entry.name === normalized);
    if (skill) this.required.set(skill.file, skill);
  }

  private track(requests: Requests): void {
    for (const { name, args } of requests.cores) {
      if (name === "skill.load") this.requireCore(args.name ?? args.skill);
    }
    for (const doc of requests.requested) this.required.set(doc.file, doc.skill);
  }

  private refresh(messages: readonly ChatMessage[], reading: boolean): void {
    const prompt = latestUserMessage(messages)?.content;
    const memory = messages.find(message => message.compaction)?.compaction;
    if (this.memory !== memory) this.verified = false;
    const newTask = this.prompt !== undefined && prompt !== this.prompt;
    if (newTask || (reading && this.verified)) this.required.clear();
    this.prompt = prompt;
    this.memory = memory;
    if (reading) this.verified = false;
  }

  private outstanding(live: ReadonlySet<string>): string | undefined {
    for (const [file, skill] of this.required) {
      if (!live.has(skill.file)) return missingCore(skill);
      if (!live.has(file)) return `Read the pending reference in full with fs.read: ${JSON.stringify(file)}. If unavailable, report the missing instructions.`;
    }
    return undefined;
  }

  deferrals(calls: readonly ToolCall[], messages: readonly ChatMessage[]): Map<ToolCall, string> {
    const deferred = new Map<ToolCall, string>();
    const requests = skillRequests(calls, this.directories);
    const reading = requests.cores.size > 0 || requests.references.size > 0;
    if (!reading && !this.required.size) return deferred;
    this.refresh(messages, reading);
    if (this.verified) return deferred;
    this.track(requests);
    const live = liveSkillFiles(messages, new Set(this.required.keys()));
    const outstanding = this.outstanding(live);
    this.verified = !reading && !outstanding;
    for (const call of calls) {
      const reason = reading ? readBarrier(call, requests, live) : workBarrier(call, outstanding);
      if (reason) deferred.set(call, reason);
    }
    return deferred;
  }
}

function workBarrier(call: ToolCall, outstanding: string | undefined): string | undefined {
  if (RUNNER_META_TOOL_NAMES.has(call.name) || call.name === "skill.list") return undefined;
  return outstanding;
}
