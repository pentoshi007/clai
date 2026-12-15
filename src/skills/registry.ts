import { open, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { safeCwd } from "../os/cwd.js";
import { getDataDir } from "../store/paths.js";
import { bundledSkillMetas, bundledSkillRoot, materializeBundledSkill } from "./bundled.js";
import { dedupeSkills, discoverSkills, normalizeSkillName } from "./discover.js";
import { skillSearchRoots } from "./locations.js";
import { parseFrontmatter } from "./frontmatter.js";
import {
  EMPTY_SKILL_INDEX,
  type LoadedSkill,
  type SkillIndex,
  type SkillMeta,
} from "./types.js";

const INDEX_TTL_MS = 10_000;
const MAX_SKILL_BYTES = 256 * 1024;
const MAX_RESOURCES = 40;
const RESOURCE_DEPTH = 2;

export interface SkillScanInput {
  readonly cwd?: string | undefined;
  readonly projectRoot?: string | undefined;
}

interface CacheEntry {
  readonly key: string;
  readonly index: SkillIndex;
}

let cache: CacheEntry | undefined;
const inflight = new Map<string, Promise<SkillIndex>>();

function scanKey(input: SkillScanInput): string {
  return JSON.stringify([
    input.projectRoot ?? "",
    input.cwd ?? safeCwd(),
    getDataDir(),
    process.env.CLAI_SKILLS_PATH ?? "",
  ]);
}

function buildIndex(
  skills: readonly SkillMeta[],
  roots: SkillIndex["roots"],
  truncated: boolean,
): SkillIndex {
  return {
    skills,
    roots,
    names: new Set(skills.map((skill) => skill.name)),
    scannedAt: Date.now(),
    truncated,
  };
}

async function scan(input: SkillScanInput): Promise<SkillIndex> {
  const cwd = input.cwd ?? safeCwd();
  const roots = skillSearchRoots({
    cwd,
    ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
  });
  const { skills, truncated } = await discoverSkills(roots);
  return buildIndex(
    dedupeSkills([...skills, ...bundledSkillMetas()]),
    [...roots, bundledSkillRoot()],
    truncated,
  );
}

export async function getSkillIndex(
  input: SkillScanInput = {},
): Promise<SkillIndex> {
  const key = scanKey(input);
  const fresh =
    cache?.key === key && Date.now() - cache.index.scannedAt < INDEX_TTL_MS;
  if (fresh) return cache!.index;
  const pending = inflight.get(key);
  if (pending) return pending;
  const work = scan(input)
    .catch(() => buildIndex(bundledSkillMetas(), [bundledSkillRoot()], true))
    .then((index) => {
      if (inflight.get(key) === work) cache = { key, index };
      return index;
    })
    .finally(() => {
      if (inflight.get(key) === work) inflight.delete(key);
    });
  inflight.set(key, work);
  return work;
}

export function skillIndexSnapshot(): SkillIndex {
  return cache?.index ?? EMPTY_SKILL_INDEX;
}

export function skillNamesSnapshot(): ReadonlySet<string> {
  return skillIndexSnapshot().names;
}

export function findSkillInSnapshot(name: string): SkillMeta | undefined {
  const normalized = normalizeSkillName(name);
  if (!normalized) return undefined;
  return skillIndexSnapshot().skills.find((skill) => skill.name === normalized);
}

export function invalidateSkillIndex(): void {
  cache = undefined;
  inflight.clear();
}

async function listResources(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > RESOURCE_DEPTH || out.length >= MAX_RESOURCES) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= MAX_RESOURCES) return;
      const child = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        await walk(child, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (/^skill\.md$/i.test(entry.name)) continue;
      out.push(relative(dir, child).split(sep).join("/"));
    }
  };
  await walk(dir, 1);
  return out.sort();
}

export function isSkillDocumentPath(path: string): boolean {
  if (!/\.md$/i.test(path)) return false;
  if (basename(path).toLowerCase() === "skill.md") return true;
  const dir = dirname(path);
  const parent = dirname(dir);
  return skillIndexSnapshot().skills.some(skill => skill.dir === dir || skill.dir === parent);
}

export async function readSkillFile(path: string, maxBytes = MAX_SKILL_BYTES): Promise<string | undefined> {
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile()) return undefined;
    if (info.size > MAX_SKILL_BYTES) {
      throw new Error(`${path} exceeds ${MAX_SKILL_BYTES} bytes. No instructions loaded. Use fs.read in ranges for the complete file.`);
    }
    if (info.size > maxBytes) {
      throw new Error(`${path} needs ${info.size} bytes. No instructions loaded. Retry this file alone without a maxBytes filter.`);
    }
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error(`${path} changed during the read. Retry skill.load.`);
    return buffer.toString("utf8", 0, offset);
  } finally {
    await file.close();
  }
}

export async function loadSkill(
  name: string,
  input: SkillScanInput = {},
): Promise<LoadedSkill | undefined> {
  const index = await getSkillIndex(input);
  const normalized = normalizeSkillName(name);
  const meta = normalized
    ? index.skills.find((skill) => skill.name === normalized)
    : undefined;
  if (!meta) return undefined;
  if (meta.scope === "bundled") await materializeBundledSkill(meta);
  const raw = await readSkillFile(meta.file);
  if (raw === undefined) return undefined;
  const { body } = parseFrontmatter(raw);
  if (!body) throw new Error(`${meta.file} has no instructions.`);
  return { meta, body, resources: await listResources(meta.dir), truncated: false };
}

export async function skillFileSignature(
  meta: SkillMeta,
): Promise<string | undefined> {
  try {
    const info = await stat(meta.file);
    return `${meta.file}:${info.mtimeMs}:${info.size}`;
  } catch {
    return undefined;
  }
}
