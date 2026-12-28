import { isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_SCOPE_ENTRIES = 32;
const MAX_SCOPE_ENTRY_CHARS = 512;
const GLOB = /[*?[\]{}]/;

const comparable = (path: string): string => {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
};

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

export function normalizeScope(value: unknown, cwd: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SCOPE_ENTRIES) {
    throw new Error(`scope must list 1 to ${MAX_SCOPE_ENTRIES} files, directories, or globs this child exclusively owns.`);
  }
  const entries = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string" || !raw.trim() || raw.length > MAX_SCOPE_ENTRY_CHARS || raw.includes("\0")) {
      throw new Error(`Each scope entry must be a non-empty path of at most ${MAX_SCOPE_ENTRY_CHARS} characters.`);
    }
    const trimmed = raw.trim();
    const absolute = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
    entries.add(GLOB.test(trimmed) ? absolute.split(sep).join("/") : absolute);
  }
  return Object.freeze([...entries].sort());
}

const compiledScopes = new WeakMap<readonly string[], readonly (string | RegExp)[]>();

export function scopeContains(scope: readonly string[], path: string): boolean {
  const target = comparable(resolve(path));
  let patterns = compiledScopes.get(scope);
  if (!patterns) {
    patterns = scope.map(entry => GLOB.test(entry) ? globPattern(entry) : comparable(entry));
    if (Object.isFrozen(scope)) compiledScopes.set(scope, patterns);
  }
  return patterns.some(pattern => typeof pattern === "string" ? within(pattern, target) : pattern.test(target));
}

export function scopesOverlap(left: readonly string[], right: readonly string[], includeDescendants = false): string | undefined {
  for (const a of left) {
    for (const b of right) {
      const pa = literalPrefix(a);
      const pb = literalPrefix(b);
      if (!within(pa, pb) && !within(pb, pa)) continue;
      const globbed = GLOB.test(a) || GLOB.test(b);
      if (!globbed || (GLOB.test(a) && GLOB.test(b))) return `${a} ↔ ${b}`;
      const [glob, literal] = GLOB.test(a) ? [a, b] : [b, a];
      const path = comparable(literal);
      const prefix = literalPrefix(glob);
      const possibleDirectory = includeDescendants || !/[^./]\.[a-z][a-z0-9]*$/i.test(path);
      if (globPattern(glob).test(path) || within(path, prefix) || (possibleDirectory && within(prefix, path))) return `${a} ↔ ${b}`;
    }
  }
  return undefined;
}

export function scopeWithin(scope: readonly string[], root: string): boolean {
  const base = comparable(resolve(root));
  return scope.every((entry) => within(base, literalPrefix(entry)));
}

export function displayScope(scope: readonly string[], cwd: string): readonly string[] {
  return scope.map((entry) => {
    const rel = relative(cwd, entry.split("/").join(sep));
    return !rel ? "." : rel.startsWith("..") || isAbsolute(rel) ? entry : rel.split(sep).join("/");
  });
}
