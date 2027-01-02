import { copyFile, lstat, mkdir, readdir, readFile, realpath, stat, symlink } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { exists, runGit } from "./workspace-git.js";
import { scopeContains } from "./scope.js";

export const LINKED_DIRECTORIES: ReadonlySet<string> = new Set(["node_modules", ".venv", "venv", "vendor", "bower_components", ".bundle", "Pods"]);
const PYTHON_ENVIRONMENTS: ReadonlySet<string> = new Set([".venv", "venv"]);
const COPIED_FILE = /^\.env(?:\.[\w.-]+)?$/;
const PLUG_AND_PLAY = [".pnp.cjs", ".pnp.loader.mjs"] as const;
const EDITABLE_FILE = /(?:\.pth|^__editable__.*)$/;
const MAX_LINKS = 256;
const MAX_COPIED_BYTES = 1024 * 1024;
const MAX_EDITABLE_BYTES = 64 * 1024;

class EditableInstall extends Error {}

export interface DependencyLinks {
  readonly linked: string[];
  readonly dropped: string[];
}

const linkType = process.platform === "win32" ? "junction" : "dir";

const insideDependencies = (path: string): boolean => path.split(sep).includes("node_modules");

const comparable = (text: string): string => {
  const slashes = text.replaceAll("\\", "/");
  return process.platform === "win32" ? slashes.toLowerCase() : slashes;
};

async function linkTo(target: string, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const directory = (await stat(target).catch(() => undefined))?.isDirectory() ?? true;
  if (directory) await symlink(target, path, linkType);
  else await copyFile(target, path);
}

async function workspaceTarget(realSource: string, entry: string): Promise<string | undefined> {
  if (!(await lstat(entry)).isSymbolicLink()) return undefined;
  const target = await realpath(entry).catch(() => undefined);
  if (target === undefined || !scopeContains([realSource], target)) return undefined;
  const local = relative(realSource, target);
  return local && !insideDependencies(local) ? local : undefined;
}

async function scopedEntries(directory: string): Promise<string[]> {
  const entries: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.name.startsWith("@") && entry.isDirectory()) entries.push(...(await readdir(path)).map((name) => join(path, name)));
    else entries.push(path);
  }
  return entries;
}

async function workspaceLinks(source: string, directory: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const realSource = await realpath(source);
  for (const entry of await scopedEntries(directory)) {
    const local = await workspaceTarget(realSource, entry);
    if (local !== undefined) found.set(relative(directory, entry), local);
  }
  return found;
}

async function linkEntries(source: string, checkout: string, from: string, to: string, links: ReadonlyMap<string, string>): Promise<void> {
  for (const entry of await scopedEntries(from)) {
    const name = relative(from, entry);
    const local = links.get(name);
    await linkTo(local === undefined ? entry : join(checkout, local), join(to, name));
  }
}

async function sitePackages(venv: string): Promise<string[]> {
  const windows = join(venv, "Lib", "site-packages");
  const versions = (await readdir(join(venv, "lib")).catch(() => [] as string[])).filter((name) => name.startsWith("python"));
  return [windows, ...versions.map((version) => join(venv, "lib", version, "site-packages"))];
}

async function pointsInside(file: string, source: string): Promise<boolean> {
  const info = await stat(file);
  if (!info.isFile() || info.size > MAX_EDITABLE_BYTES) return false;
  return comparable(await readFile(file, "utf8")).includes(comparable(source));
}

async function assertNoEditableInstalls(source: string, venv: string): Promise<void> {
  for (const site of await sitePackages(venv)) {
    for (const name of await readdir(site).catch(() => [] as string[])) {
      if (!EDITABLE_FILE.test(name) || !await pointsInside(join(site, name), source)) continue;
      throw new EditableInstall(`isolation "worktree" cannot isolate editable installs in ${relative(source, venv)}; use "shared".`);
    }
  }
}

async function linkDirectory(source: string, checkout: string, path: string): Promise<void> {
  const from = join(source, path);
  const to = join(checkout, path);
  if (PYTHON_ENVIRONMENTS.has(basename(path))) await assertNoEditableInstalls(source, from);
  const links = basename(path) === "node_modules" ? await workspaceLinks(source, from) : new Map<string, string>();
  if (!links.size) return linkTo(from, to);
  await mkdir(to, { recursive: true });
  await linkEntries(source, checkout, from, to, links);
}

async function copyMissing(from: string, to: string, limit = Number.POSITIVE_INFINITY): Promise<void> {
  if ((await stat(from)).size > limit || await exists(to)) return;
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
}

async function ignoredEntries(source: string, signal?: AbortSignal): Promise<string[]> {
  const listed = await runGit(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { cwd: source, signal });
  return listed.stdout.toString("utf8").split("\0").filter(Boolean);
}

async function linkEntry(source: string, checkout: string, entry: string, links: DependencyLinks): Promise<void> {
  const path = entry.endsWith("/") ? entry.slice(0, -1) : entry;
  const name = basename(path);
  if (!entry.endsWith("/")) return COPIED_FILE.test(name) ? copyMissing(join(source, path), join(checkout, path), MAX_COPIED_BYTES) : undefined;
  if (!LINKED_DIRECTORIES.has(name) || await exists(join(checkout, path))) return;
  if (links.linked.length >= MAX_LINKS) {
    links.dropped.push(path);
    return;
  }
  await linkDirectory(source, checkout, path);
  links.linked.push(path);
}

export async function linkDependencies(source: string, checkout: string, signal?: AbortSignal): Promise<DependencyLinks> {
  const links: DependencyLinks = { linked: [], dropped: [] };
  for (const entry of await ignoredEntries(source, signal)) {
    signal?.throwIfAborted();
    await linkEntry(source, checkout, entry, links).catch((error: unknown) => {
      if (error instanceof EditableInstall) throw error;
    });
  }
  for (const name of PLUG_AND_PLAY) {
    if (await exists(join(source, name))) await copyMissing(join(source, name), join(checkout, name)).catch(() => undefined);
  }
  return links;
}
