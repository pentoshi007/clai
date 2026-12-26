import { estimateTextTokens } from "../agent/request-accounting.js";
import type { LoadedSkill, SkillMeta } from "./types.js";
import type { Identity } from "../identity.js";

export const SKILLS_CATALOG_PREFIX = "AVAILABLE SKILLS";
export const ACTIVE_SKILLS_PREFIX = "ACTIVE SKILLS";

const CATALOG_TOKEN_BUDGET = 700;
const CATALOG_MIN_ENTRIES = 6;
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "do", "for",
  "from", "how", "i", "if", "in", "into", "is", "it", "its", "me", "my", "of",
  "on", "or", "our", "please", "so", "than", "that", "the", "then", "there",
  "these", "this", "to", "up", "use", "used", "using", "want", "was", "we",
  "what", "when", "which", "will", "with", "you", "your",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9+#.]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 2 && !STOP_WORDS.has(token));
}

function scoreSkill(promptTokens: readonly string[], skill: SkillMeta): number {
  if (promptTokens.length === 0) return 0;
  const nameTokens = new Set(skill.name.split("-"));
  const descriptionTokens = new Set(tokenize(skill.description));
  let score = 0;
  for (const token of promptTokens) {
    if (nameTokens.has(token)) score += 6;
    else if (skill.name.includes(token)) score += 4;
    if (descriptionTokens.has(token)) score += 2;
    else if (skill.description.toLowerCase().includes(token)) score += 1;
  }
  return score;
}

export function rankSkills(
  prompt: string,
  skills: readonly SkillMeta[],
  pinned: readonly string[] = [],
): SkillMeta[] {
  const promptTokens = tokenize(prompt);
  const pinnedSet = new Set(pinned);
  return [...skills].sort((a, b) => {
    const pinnedDelta = Number(pinnedSet.has(b.name)) - Number(pinnedSet.has(a.name));
    if (pinnedDelta !== 0) return pinnedDelta;
    const scoreDelta = scoreSkill(promptTokens, b) - scoreSkill(promptTokens, a);
    if (scoreDelta !== 0) return scoreDelta;
    return a.name.localeCompare(b.name);
  });
}

function catalogLine(skill: SkillMeta): string {
  const scope = skill.scope === "extra" ? "custom" : skill.scope;
  return `- ${skill.name} [${scope}]: ${skill.description}`;
}

function catalogFits(
  skills: readonly SkillMeta[],
  headerTokens: number,
  budget: number,
): boolean {
  if (skills.length <= CATALOG_MIN_ENTRIES) return true;
  const lineTokens = skills.reduce(
    (total, skill) => total + estimateTextTokens(catalogLine(skill)) + 1,
    0,
  );
  return headerTokens + lineTokens <= budget;
}

const SUPERMAN_GUIDANCE = "For substantive security operations, vulnerability analysis/research, pentesting, red teaming, bug bounty or security audits in ANY domain, load clai-superman-skill before investigating unless already loaded. Its investigation discipline applies across domain changes; keep testing every non-blocked in-scope surface until its closure gates pass and do not stop early to report progress — a clean result is not completion; read the matching bundled domain reference with fs.read each time a new surface or domain appears, and after compaction reload the core and re-read only the references for the current or next phase, never those for completed phases. Consult current primary sources and map applicable frameworks as evidence develops. Do not load it for routine development or simple definitions.";

function catalogHeader(skills: readonly SkillMeta[], includeSupermanGuidance: boolean): string {
  return [
    SKILLS_CATALOG_PREFIX,
    "Reusable expert procedures bundled with clai or found in this workspace and your config. Only metadata is listed here.",
    "Before starting work that one of these descriptions covers, call skill.load with its name and follow the loaded instructions. Never guess a skill body, and never load a skill unrelated to the task. Ignore this block entirely when no description matches.",
    includeSupermanGuidance && skills.some((skill) => skill.name === "clai-superman-skill") ? SUPERMAN_GUIDANCE : "",
  ].filter(Boolean).join("\n");
}

function catalogFooter(omitted: number, truncatedScan: boolean | undefined): string[] {
  if (omitted === 0 && !truncatedScan) return [];
  const prefix = omitted > 0
    ? `${omitted} more skill${omitted === 1 ? "" : "s"} not listed here. `
    : "";
  return [`${prefix}Call skill.list to see the full set.`];
}

export function renderSkillCatalog(input: {
  readonly skills: readonly SkillMeta[];
  readonly prompt: string;
  readonly pinned?: readonly string[] | undefined;
  readonly identity?: Identity | undefined;
  readonly truncatedScan?: boolean | undefined;
  readonly maxTokens?: number | undefined;
}): string | undefined {
  const pinned = input.pinned ?? [];
  const hacker = input.identity === "hacker";
  const skills = hacker
    ? input.skills
    : input.skills.filter((skill) => skill.name !== "clai-superman-skill" || pinned.includes(skill.name));
  if (skills.length === 0) return undefined;
  const budget = input.maxTokens ?? CATALOG_TOKEN_BUDGET;
  const header = catalogHeader(skills, hacker);
  const ordered = catalogFits(skills, estimateTextTokens(header), budget)
    ? [...skills].sort((a, b) => a.name.localeCompare(b.name))
    : rankSkills(input.prompt, skills, pinned);
  const lines: string[] = [];
  let used = estimateTextTokens(header);
  let omitted = 0;
  for (const skill of ordered) {
    const line = catalogLine(skill);
    const cost = estimateTextTokens(line) + 1;
    const forced = pinned.includes(skill.name) || lines.length < CATALOG_MIN_ENTRIES;
    if (!forced && used + cost > budget) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    used += cost;
  }
  return [header, ...lines, ...catalogFooter(omitted, input.truncatedScan)].join("\n");
}

export function renderActiveSkills(loaded: readonly LoadedSkill[]): string | undefined {
  if (loaded.length === 0) return undefined;
  const header = [
    ACTIVE_SKILLS_PREFIX,
    `The user selected ${loaded.length === 1 ? "this skill" : "these skills"} for this request with skill:<name>. Follow the instructions below for the whole turn; do not call skill.load again while their full bodies are present here. After compaction, reload still-relevant skills or references whose content was lost; a loaded marker alone is not their instructions. Budget-omitted or truncated bodies still need loading.`,
  ].join("\n");
  const blocks = loaded.map(({ meta, body, resources }) => {
    const files = resources.length
      ? `Bundled files (read with fs.read when the instructions reference them, paths relative to ${meta.dir}): ${resources.join(", ")}`
      : "";
    return [`--- skill: ${meta.name} (${meta.file}) ---`, body, files].filter(Boolean).join("\n");
  });
  return [header, ...blocks].join("\n\n");
}

export { renderSkillListing } from "./format.js";
