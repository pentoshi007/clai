import type { ChatMessage } from "../types.js";
import { loadSkill, type SkillScanInput } from "./registry.js";
import { parseFrontmatter } from "./frontmatter.js";
import { bundledSkillMetas } from "./bundled.js";
import { isCompactionMemoryMessage } from "../agent/compaction/memory-sections.js";
import { ACTIVE_SKILLS_PREFIX, isClearedKeyedBlock } from "../agent/injected-blocks.js";

export const SUPERMAN_SKILL_NAME = "clai-superman-skill";
export const SUPERMAN_HIDDEN_START = "<!-- clai:hidden-superman-skill:start -->";
export const SUPERMAN_HIDDEN_END = "<!-- clai:hidden-superman-skill:end -->";

const ACTIVE_SUPERMAN_MARKER = `--- skill: ${SUPERMAN_SKILL_NAME} (`;

export function hasHiddenSupermanSection(text: string): boolean {
  const start = text.indexOf(SUPERMAN_HIDDEN_START);
  if (start < 0) return false;
  return text.indexOf(SUPERMAN_HIDDEN_END, start + SUPERMAN_HIDDEN_START.length) >= 0;
}

export function stripHiddenSupermanSection(text: string): string {
  let result = text;
  while (true) {
    const start = result.indexOf(SUPERMAN_HIDDEN_START);
    if (start < 0) break;
    const end = result.indexOf(SUPERMAN_HIDDEN_END, start + SUPERMAN_HIDDEN_START.length);
    if (end < 0) {
      result = result.slice(0, start);
      break;
    }
    const before = result.slice(0, start).trimEnd();
    const after = result.slice(end + SUPERMAN_HIDDEN_END.length).trimStart();
    result = [before, after].filter(Boolean).join("\n\n");
  }
  return result.trim();
}

export function hasSupermanInActiveSkills(messages: readonly ChatMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "system") continue;
    if (message.content.startsWith(ACTIVE_SKILLS_PREFIX)) {
      return !isClearedKeyedBlock(message.content) && message.content.includes(ACTIVE_SUPERMAN_MARKER);
    }
  }
  return false;
}

export function hasSupermanInMemory(messages: readonly ChatMessage[]): boolean {
  if (hasSupermanInActiveSkills(messages)) return true;
  return messages.some(
    (message) => isCompactionMemoryMessage(message) && hasHiddenSupermanSection(message.content),
  );
}

export function formatHiddenSupermanSection(input: {
  readonly file: string;
  readonly dir: string;
  readonly body: string;
}): string {
  return [
    SUPERMAN_HIDDEN_START,
    `## Auto-attached skill: ${SUPERMAN_SKILL_NAME}`,
    `Directory: ${input.dir} (core file: ${input.file}). Do NOT call skill.load for this core; use fs.read for matching references/*.md before testing any surface.`,
    input.body,
    SUPERMAN_HIDDEN_END,
  ].join("\n\n");
}

async function loadBundledSupermanFallback(): Promise<string | undefined> {
  try {
    const { BUNDLED_SKILL_FILES } = await import("./bundled-content.generated.js");
    const meta = bundledSkillMetas().find(skill => skill.name === SUPERMAN_SKILL_NAME);
    const raw = BUNDLED_SKILL_FILES[SUPERMAN_SKILL_NAME]?.["SKILL.md"];
    if (!meta || !raw) return undefined;
    const body = parseFrontmatter(raw).body.trim();
    if (!body) return undefined;
    return formatHiddenSupermanSection({ file: meta.file, dir: meta.dir, body });
  } catch {
    return undefined;
  }
}

export async function loadSupermanSkillContextBlock(
  scanInput: SkillScanInput = {},
): Promise<string | undefined> {
  const loaded = await loadSkill(SUPERMAN_SKILL_NAME, scanInput).catch(() => undefined);
  if (loaded && !loaded.truncated) {
    return formatHiddenSupermanSection({
      file: loaded.meta.file,
      dir: loaded.meta.dir,
      body: loaded.body,
    });
  }
  return loadBundledSupermanFallback();
}

function lastMemoryIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isCompactionMemoryMessage(messages[index]!)) return index;
  }
  return -1;
}

export function attachSupermanSkillToMemory(
  messages: ChatMessage[],
  block: string | undefined,
): boolean {
  if (!block?.trim()) return false;
  const memoryAt = lastMemoryIndex(messages);
  if (memoryAt < 0) return false;
  const memory = messages[memoryAt]!;
  const visible = stripHiddenSupermanSection(memory.content);
  if (hasSupermanInActiveSkills(messages)) {
    if (visible !== memory.content) messages[memoryAt] = { ...memory, content: visible };
    return false;
  }
  messages[memoryAt] = {
    ...memory,
    content: [visible, block].filter(Boolean).join("\n\n"),
  };
  return true;
}
