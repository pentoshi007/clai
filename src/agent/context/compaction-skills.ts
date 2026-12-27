import { basename, dirname, isAbsolute, relative } from "node:path";
import { resolveToolPath as readPath } from "../project-root.js";
import type { ChatMessage, CompactedSkill, NativeToolCall } from "../../types.js";
import { ACTIVE_SKILLS_PREFIX } from "../../skills/catalog.js";
import { parseFsReadInput, type FsReadFileInput } from "../../tools/fs/read-input.js";
import { parseFsReadSections } from "../../tools/fs/read-sections.js";
import { completedToolGroups, parseCanonicalTextToolCalls } from "../tool-history-projection.js";
import { latestKeyedBlock } from "../injected-blocks.js";
import { withoutSection } from "../compaction/memory-sections.js";
import { DEFAULT_IDENTITY, type Identity } from "../../identity.js";

const RECOVERY_HEADING = "## Skill recovery after compaction";
const SUPERMAN = "clai-superman-skill";
const MAX_SKILLS = 12;
const MAX_RESOURCES = 8;
const MAX_RECOVERY_CHARS = 6000;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

function rememberSkill(skills: Map<string, CompactedSkill>, skill: CompactedSkill): void {
  if (!SKILL_NAME.test(skill.name) || !isAbsolute(skill.file) || !corePath(skill.file)) return;
  if (skill.file.length > 1024 || /[\r\n\0]/.test(skill.file)) return;
  const prior = skills.get(skill.name);
  const resources = prior?.file === skill.file ? [...prior.resources, ...skill.resources] : skill.resources;
  skills.delete(skill.name);
  skills.set(skill.name, { ...skill, resources: [...new Set(resources)].slice(-MAX_RESOURCES) });
}

const OMITTED_CONTENT = /^(?:\[(?:Output exceeds |File content exceeds |Output truncated;|Evidence truncated |duplicate tool output |context-note\])|…\((?:trimmed oversized dump|truncated; read |skill body truncated)|Not inlined \(turn budget reached\))/m;
const TRUNCATED_PREVIEW = /^\.\.\. \((?:[^\n]+ bytes? omitted from shell preview|(?:[\d,.]+ bytes \/ ~)?[\d,.]+ (?:output )?lines truncated)\)/m;
const PARTIAL_FILE = /^(?:# (?:hasMore=true|truncated at |Content capped at |Output clipped|auto-head: |fs\.read path=.+ (?:truncated=true|pattern=))|Path is a directory \(not a file\)|Bodies omitted; coverage is incomplete)/m;

function incompleteBody(text: string): boolean {
  return !text || text === "(empty file)" || OMITTED_CONTENT.test(text) || TRUNCATED_PREVIEW.test(text);
}

function skillRecord(name: string, file: string, body: string): CompactedSkill {
  const incomplete = incompleteBody(body.trim());
  return { name, file, resources: [], ...(incomplete ? { incomplete: true } : {}) };
}

function systemSkills(message: ChatMessage): readonly CompactedSkill[] {
  const stored = message.compaction?.skills ?? [];
  if (!message.content.startsWith(ACTIVE_SKILLS_PREFIX)) return stored;
  const blocks = [...message.content.matchAll(/^--- skill: ([a-z0-9-]+) \((.+)\) ---$/gm)];
  const selected = blocks.map((match, index) => {
    const body = message.content.slice(match.index + match[0].length, blocks[index + 1]?.index);
    return skillRecord(match[1]!, match[2]!, body);
  });
  return [...stored, ...selected];
}

function succeeded(message: ChatMessage): boolean {
  if (message.ok !== undefined) return message.ok;
  return /^Tool [^\n]+ result \(exit=[^,\n]+, ok=true\):/.test(message.content);
}

function loadedSkill(message: ChatMessage): CompactedSkill | undefined {
  if (!succeeded(message)) return undefined;
  const text = message.content.replace(/^Tool skill\.load result [^\n]*\n/, "");
  const header = /^skill: ([a-z0-9-]+) \[[^\n]*\]\r?\nfile: ([^\r\n]+)/.exec(text);
  if (!header) return undefined;
  const body = /\r?\n\r?\n---\r?\n\r?\n/.exec(text);
  return skillRecord(header[1]!, header[2]!, body ? text.slice(body.index + body[0].length) : "");
}

function completeFile(file: FsReadFileInput, body: string): boolean {
  if (file.pattern || (file.startLine ?? file.offset ?? 1) > 1) return false;
  const text = body.trim();
  if (incompleteBody(text) || PARTIAL_FILE.test(text)) return false;
  if (file.limit === undefined && file.endLine === undefined) return true;
  return /^# hasMore=false$/m.test(text);
}

function readPaths(message: ChatMessage, call: NativeToolCall | undefined): string[] {
  if (!call) return [];
  const { after: _after, ...args } = call.args;
  const input = parseFsReadInput(args);
  if (!input.ok) return [];
  if (!input.multiple) {
    const file = input.files[0]!;
    const body = message.content.replace(/^Tool fs\.read result [^\n]*(?:\n|$)/, "");
    return succeeded(message) && completeFile(file, body) ? [readPath(file.path)] : [];
  }
  return parseFsReadSections(message.content).flatMap(section => {
    if (!section.ok || section.total !== input.files.length) return [];
    const file = input.files[section.index - 1]!;
    if (readPath(section.path) !== readPath(file.path)) return [];
    if (!message.content.includes(`\n# end fs.read file=${section.index}/${section.total}`)) return [];
    return completeFile(file, section.body) ? [readPath(file.path)] : [];
  });
}

function selectedPaths(call: NativeToolCall, result: ChatMessage): string[] {
  if (call.name === "fs.read") return readPaths(result, call);
  if (call.name !== "skill.load") return [];
  const skill = loadedSkill(result);
  return skill && !skill.incomplete ? [skill.file] : [];
}

function activeFiles(messages: readonly ChatMessage[]): string[] {
  const content = latestKeyedBlock(messages, ACTIVE_SKILLS_PREFIX);
  if (!content) return [];
  return systemSkills({ role: "system", content }).filter(skill => !skill.incomplete).map(skill => skill.file);
}

type Group = ReturnType<typeof completedToolGroups>[number];

function corePath(path: string): boolean {
  return basename(path).toLowerCase() === "skill.md";
}

function groupDocuments(group: Group): string[] {
  const paths: string[] = [];
  for (const call of group.calls) {
    const result = group.resultById.get(call.id)!;
    const docs = selectedPaths(call, result);
    if (docs.some(path => !/\.md$/i.test(path))) return [];
    if (!docs.length && succeeded(result)) return [];
    paths.push(...docs);
  }
  return paths;
}

function selectedGroups(messages: readonly ChatMessage[], start: number): Set<Group> {
  const directories = new Set(activeFiles(messages).map(file => dirname(file)));
  const cores = new Map<string, Group>();
  const references = new Map<string, Group>();
  let reading = false;
  for (const group of completedToolGroups(messages)) {
    const docs = groupDocuments(group);
    if (docs.length && docs.every(corePath)) {
      for (const path of docs) cores.set(dirname(path), group);
      references.clear();
      reading = false;
      continue;
    }
    if (group.start < start) continue;
    const related = docs.length > 0 && docs.every(path => {
      const dir = dirname(path);
      return [dir, dirname(dir)].some(root => cores.has(root) || directories.has(root));
    });
    if (!related) {
      reading = false;
      continue;
    }
    if (!reading) references.clear();
    for (const path of docs) references.set(path, group);
    reading = true;
  }
  return groupsWithCores(cores, references, start);
}

function groupsWithCores(cores: Map<string, Group>, references: Map<string, Group>, start: number): Set<Group> {
  const selected = new Set([...cores.values()].filter(group => group.start >= start));
  for (const [path, group] of references) {
    const dir = dirname(path);
    const core = cores.get(dir) ?? cores.get(dirname(dir));
    if (core) selected.add(core);
    selected.add(group);
  }
  return selected;
}

export function activeSkillMessages(messages: readonly ChatMessage[], user: ChatMessage | undefined): Set<ChatMessage> {
  const selected = new Set<ChatMessage>();
  if (!user) return selected;
  const start = messages.lastIndexOf(user) + 1;
  const active = latestKeyedBlock(messages, ACTIVE_SKILLS_PREFIX);
  const block = active && messages.find(msg => msg.role === "system" && msg.content === active);
  if (block) selected.add(block);
  for (const group of selectedGroups(messages, start)) {
    for (const msg of messages.slice(group.start, group.end)) selected.add(msg);
  }
  return selected;
}

function rememberRead(skills: Map<string, CompactedSkill>, path: string): void {
  if (corePath(path)) {
    rememberSkill(skills, { name: basename(dirname(path)), file: path, resources: [] });
    return;
  }
  for (const skill of [...skills.values()]) {
    const resource = relative(dirname(skill.file), path).split("\\").join("/");
    if (!resource || resource.startsWith("../") || isAbsolute(resource)) continue;
    if (resource.length > 512 || /[\r\n\0]/.test(resource)) continue;
    rememberSkill(skills, { ...skill, resources: [...skill.resources.filter(value => value !== resource), resource] });
  }
}

function rememberTool(skills: Map<string, CompactedSkill>, message: ChatMessage, call: NativeToolCall | undefined): void {
  const name = call?.name ?? message.name ?? /^Tool ([\w.]+) result /.exec(message.content)?.[1];
  if (name === "skill.load") {
    const skill = loadedSkill(message);
    if (skill) rememberSkill(skills, skill);
    return;
  }
  if (name === "fs.read") {
    for (const path of readPaths(message, call)) rememberRead(skills, path);
  }
}

function boundedSkills(skills: Map<string, CompactedSkill>, identity: Identity): CompactedSkill[] {
  const priority = identity === "hacker" ? skills.get(SUPERMAN) : undefined;
  const recent = [...skills.values()].reverse();
  if (priority) recent.unshift(priority);
  const selected = new Set<CompactedSkill>();
  let remaining = MAX_RECOVERY_CHARS;
  for (const skill of recent) {
    if (selected.has(skill)) continue;
    const cost = JSON.stringify(skill).length + 100;
    if (cost > remaining) continue;
    selected.add(skill);
    remaining -= cost;
    if (selected.size === MAX_SKILLS) break;
  }
  return [...skills.values()].filter(skill => selected.has(skill));
}

export function compactedSkills(
  messages: readonly ChatMessage[],
  identity: Identity = DEFAULT_IDENTITY,
): CompactedSkill[] {
  const skills = new Map<string, CompactedSkill>();
  const calls = new Map<string, NativeToolCall>();
  let textCalls: NativeToolCall[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      for (const skill of systemSkills(message)) rememberSkill(skills, skill);
    }
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) calls.set(call.id, call);
      textCalls = message.toolCalls?.length ? [] : parseCanonicalTextToolCalls(message.content);
    }
    if (message.role === "tool") {
      const call = message.toolCallId ? calls.get(message.toolCallId) : textCalls.shift();
      rememberTool(skills, message, call);
    }
  }
  return boundedSkills(skills, identity);
}

export function withoutSkillRecovery(text: string): string {
  return withoutSection(text, RECOVERY_HEADING);
}

export function renderSkillRecovery(
  skills: readonly CompactedSkill[],
  identity: Identity = DEFAULT_IDENTITY,
): string {
  if (identity === "hacker") {
    const listed = skills.filter(skill => skill.name !== SUPERMAN || skill.resources.length > 0);
    if (!listed.length) return "";
    return [
      RECOVERY_HEADING,
      "A recorded skill load is not its instructions: reload any still-relevant non-auto-attached skill core missing from live context with skill.load before resuming.",
      "Re-establish your stage from disk (ledger.md, surfaces/index.md, findings/, plan.md). If you are still working on a surface or about to start one and its matching references/*.md content is no longer in live context, fs.read those active-surface references again before probing — never re-read guides for completed surfaces.",
      ...listed.map(skill => [
        skill.name === SUPERMAN
          ? `- ${skill.name}: ${JSON.stringify(skill.file)} (core auto-attached)`
          : `- ${skill.name}: ${JSON.stringify(skill.file)}${skill.incomplete ? " (incomplete core)" : ""}`,
        ...(skill.resources.length ? [`  Previously read resources, relative to that skill directory: ${skill.resources.map(resource => JSON.stringify(resource)).join(", ")}`] : []),
      ].join("\n")),
    ].join("\n");
  }
  const guidance = "Before resuming that work, reload any still-relevant skill core missing from live context with skill.load, then re-read with fs.read only the references the current stage needs — never those for completed work — and continue the remaining unfinished work without stopping to report progress, blockers or pending tasks.";
  return [
    RECOVERY_HEADING,
    `A recorded skill load is not its instructions. Before continuing after this compaction, first use skill.load for any still-relevant core missing from live context. ${guidance} Re-establish your current stage from durable artifacts on disk (ledger, surface records, findings, plan/task state) rather than memory, and use fs.read only for the references required by the current stage and the next step. Recheck applicability when the step changes. Skip unrelated skills and bodies still fully present. Summaries, clipped results and 'loaded' markers do not count as full content.`,
    ...skills.map(skill => [
      `- ${skill.name}: ${JSON.stringify(skill.file)}${skill.incomplete ? " (incomplete core)" : ""}`,
      ...(skill.resources.length ? [`  Previously read resources, relative to that skill directory: ${skill.resources.map(resource => JSON.stringify(resource)).join(", ")}`] : []),
    ].join("\n")),
    ...(skills.length ? ["This is a bounded recent-load index, not an exhaustive applicability list or a re-read list; load only what the current phase or the phase about to start needs, and load other guidance when the current task requires it."] : []),
  ].join("\n");
}
