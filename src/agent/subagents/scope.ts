import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { foldPathCase } from "../../os/case-folding.js";
import { canonicalizeForContainment } from "../../tools/fs.js";

export const MAX_SCOPE_ENTRIES = 32;
export const MAX_SHARED_FILES = 8;
const MAX_SCOPE_ENTRY_CHARS = 512;
const GLOB = /[*?[\]{}]/;

const comparable = (path: string): string => foldPathCase(path.replace(/\\/g, "/").replace(/\/+$/, "") || "/");

const canonical = (path: string): string => canonicalizeForContainment(path) ?? resolve(path);

const within = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

function literalPrefix(entry: string): string {
  const segments = comparable(entry).split("/");
  const index = segments.findIndex((segment) => GLOB.test(segment));
  return index < 0 ? segments.join("/") : segments.slice(0, index).join("/") || "/";
}

function globPattern(entry: string): RegExp {
  let source = "";
  const text = comparable(entry);
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "*" && text[index + 1] === "*") {
      const slash = text[index + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      index += slash ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}(?:/.*)?$`, process.platform === "win32" ? "i" : "");
}

function canonicalEntry(absolute: string, glob: boolean): string {
  if (!glob) return canonical(absolute);
  const segments = absolute.split(sep);
  const index = segments.findIndex((segment) => GLOB.test(segment));
  const prefix = segments.slice(0, index).join(sep);
  const { root } = parse(absolute);
  return join(canonical(prefix.length < root.length ? root : prefix), ...segments.slice(index)).split(sep).join("/");
}

const canonicalScopes = new WeakMap<readonly string[], readonly string[]>();

function canonicalScope(scope: readonly string[]): readonly string[] {
  const cached = canonicalScopes.get(scope);
  if (cached) return cached;
  const entries = scope.map((entry) => canonicalEntry(resolve(entry), GLOB.test(entry)));
  if (Object.isFrozen(scope)) canonicalScopes.set(scope, entries);
  return entries;
}

export function normalizeScope(value: unknown, cwd: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SCOPE_ENTRIES) {
    throw new Error(`scope must list 1 to ${MAX_SCOPE_ENTRIES} files, directories, or globs this child exclusively owns.`);
  }
  const base = canonical(cwd);
  const entries = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string" || !raw.trim() || raw.length > MAX_SCOPE_ENTRY_CHARS || raw.includes("\0")) {
      throw new Error(`Each scope entry must be a non-empty path of at most ${MAX_SCOPE_ENTRY_CHARS} characters.`);
    }
    const trimmed = raw.trim();
    entries.add(canonicalEntry(isAbsolute(trimmed) ? resolve(trimmed) : resolve(base, trimmed), GLOB.test(trimmed)));
  }
  return Object.freeze([...entries].sort());
}

const literalFile = (entry: unknown): entry is string =>
  typeof entry === "string" && entry.trim().length > 0 && entry.length <= MAX_SCOPE_ENTRY_CHARS && !entry.includes("\0") && !GLOB.test(entry);

export function normalizeSharedFiles(value: unknown, cwd: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_SHARED_FILES || !value.every(literalFile)) {
    throw new Error(`shared must list at most ${MAX_SHARED_FILES} literal file paths of at most ${MAX_SCOPE_ENTRY_CHARS} characters.`);
  }
  const base = canonical(cwd);
  const files = value.map((entry) => sharedFile(entry.trim(), base));
  return Object.freeze([...new Set(files)].sort());
}

function sharedFile(entry: string, base: string): string {
  const path = canonicalizeForContainment(isAbsolute(entry) ? entry : resolve(base, entry));
  if (path) return path;
  throw new Error(`shared file ${entry} does not resolve to a real path: it is a dangling or looping link, or a folder on its path is unreadable. List the file the link points to instead.`);
}

export function validSharedFiles(value: unknown, root: string): boolean {
  if (!Array.isArray(value) || value.length > MAX_SHARED_FILES || !value.every(literalFile)) return false;
  return value.every((file) => isAbsolute(file)) && scopeWithin(value, root);
}

const compiledScopes = new WeakMap<readonly string[], readonly (string | RegExp)[]>();

function compiledScope(scope: readonly string[]): readonly (string | RegExp)[] {
  const cached = compiledScopes.get(scope);
  if (cached) return cached;
  const patterns = canonicalScope(scope).map(entry => GLOB.test(entry) ? globPattern(entry) : comparable(entry));
  if (Object.isFrozen(scope)) compiledScopes.set(scope, patterns);
  return patterns;
}

function scopeMatches(scope: readonly string[], canonicalPath: string): boolean {
  const target = comparable(canonicalPath);
  return compiledScope(scope).some(pattern => typeof pattern === "string" ? within(pattern, target) : pattern.test(target));
}

export function scopeContains(scope: readonly string[], path: string): boolean {
  return scopeMatches(scope, canonical(path));
}

export function scopeContainsEntry(scope: readonly string[], path: string): boolean {
  return scopeMatches(scope, join(canonical(dirname(path)), basename(path)));
}

function segmentsCompatible(left: string, right: string): boolean {
  if (left === right) return true;
  if (!GLOB.test(left)) return GLOB.test(right) && globPattern(right).test(left);
  if (!GLOB.test(right)) return globPattern(left).test(right);
  const a = left.split(GLOB);
  const b = right.split(GLOB);
  const sameStart = a[0]!.startsWith(b[0]!) || b[0]!.startsWith(a[0]!);
  return sameStart && (a.at(-1)!.endsWith(b.at(-1)!) || b.at(-1)!.endsWith(a.at(-1)!));
}

function pathsMayOverlap(left: string, right: string, includeDescendants: boolean): boolean {
  const a = comparable(left).split("/");
  const b = comparable(right).split("/");
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i]!.includes("**") || b[i]!.includes("**")) break;
    if (!segmentsCompatible(a[i]!, b[i]!)) return false;
  }
  if (includeDescendants || GLOB.test(left) === GLOB.test(right)) return true;
  const [glob, literal] = GLOB.test(left) ? [left, right] : [right, left];
  const path = comparable(literal);
  return !/[^./]\.[a-z][a-z0-9]*$/i.test(path) || within(path, literalPrefix(glob)) || globPattern(glob).test(path);
}

export function scopesOverlap(left: readonly string[], right: readonly string[], includeDescendants = false): string | undefined {
  const rights = canonicalScope(right);
  for (const [index, entry] of canonicalScope(left).entries()) {
    const overlap = rights.findIndex((other) => pathsMayOverlap(entry, other, includeDescendants));
    if (overlap >= 0) return `${left[index]} ↔ ${right[overlap]}`;
  }
  return undefined;
}

export function scopeWithin(scope: readonly string[], root: string): boolean {
  const base = comparable(canonical(root));
  return canonicalScope(scope).every((entry) => within(base, literalPrefix(entry)));
}

function insideRelative(root: string, path: string): string | undefined {
  const rel = relative(root, path);
  return rel.startsWith("..") || isAbsolute(rel) ? undefined : rel;
}

export function displayScope(scope: readonly string[], cwd: string): readonly string[] {
  const roots = [cwd, canonical(cwd)];
  return scope.map((entry) => {
    const native = entry.split("/").join(sep);
    const rel = roots.map((root) => insideRelative(root, native)).find((value) => value !== undefined);
    if (rel === undefined) return entry;
    return rel ? rel.split(sep).join("/") : ".";
  });
}
