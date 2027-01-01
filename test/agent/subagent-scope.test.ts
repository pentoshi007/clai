import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { displayScope, normalizeScope, normalizeSharedFiles, scopeContains, scopesOverlap, scopeWithin } from "../../src/agent/subagents/scope.js";

const root = resolve("/project");
const scope = (...entries: string[]) => normalizeScope(entries, root);

describe("subagent write scopes", () => {
  it("normalizes relative entries against the project and rejects empty scopes", () => {
    expect(scope("src/auth", "./src/auth")).toEqual([join(root, "src/auth")]);
    expect(() => normalizeScope([], root)).toThrow(/scope must list/);
    expect(() => normalizeScope([""], root)).toThrow(/non-empty path/);
  });

  it("matches files, directory prefixes and globs on segment boundaries", () => {
    expect(scopeContains(scope("src/auth"), join(root, "src/auth/login.ts"))).toBe(true);
    expect(scopeContains(scope("src/auth"), join(root, "src/authz/login.ts"))).toBe(false);
    expect(scopeContains(scope("src/**/*.test.ts"), join(root, "src/a/b/c.test.ts"))).toBe(true);
    expect(scopeContains(scope("src/*.ts"), join(root, "src/a/b.ts"))).toBe(false);
  });

  it("detects overlaps conservatively and allows disjoint ownership", () => {
    expect(scopesOverlap(scope("src/auth"), scope("src/auth/login.ts"))).toBeDefined();
    expect(scopesOverlap(scope("src/auth"), scope("src/db"))).toBeUndefined();
    expect(scopesOverlap(scope("src/**/*.ts"), scope("src/db/index.ts"))).toBeDefined();
    expect(scopesOverlap(scope("src/**/*.ts"), scope("src/db/README.md"))).toBeUndefined();
    expect(scopesOverlap(scope("src/**/*.ts"), scope("src/v1.0"))).toBeDefined();
    expect(scopesOverlap(scope("**/*.yml"), scope(".github"))).toBeDefined();
    expect(scopesOverlap(scope("src"), scope("src/db/*.md"))).toBeDefined();
  });

  it.each([
    ["src/*.ts", "src/*.md"], ["src/auth-*.ts", "src/db-*.ts"],
    ["src/auth-*/**", "src/docs"], ["src/*.ts", "src/docs/readme"],
  ])("does not block provably disjoint path segments: %s and %s", (a, b) => {
    expect(scopesOverlap(scope(a), scope(b), true)).toBeUndefined();
    expect(scopesOverlap(scope(b), scope(a), true)).toBeUndefined();
  });

  it.each([
    ["src/*.ts", "src/*.test.ts"], ["src/a*", "src/auth-*.ts"], ["src/**/api/*", "src/db/api/file"],
    ["src/*.ts", "src/module.ts/child.md"], ["src/*/auth/*.ts", "src/users/auth/**"],
  ])("still blocks paths that might overlap: %s and %s", (a, b) => {
    expect(scopesOverlap(scope(a), scope(b), true)).toBeDefined();
    expect(scopesOverlap(scope(b), scope(a), true)).toBeDefined();
  });

  it("checks containment in a project root and displays relative entries", () => {
    expect(scopeWithin(scope("src", "test/**"), root)).toBe(true);
    expect(scopeWithin(normalizeScope(["../other"], root), root)).toBe(false);
    expect(displayScope(scope("src/auth", "."), root)).toEqual([".", "src/auth"]);
  });
});

describe("subagent scope path identity", () => {
  const platform = process.platform;
  let base: string | undefined;
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    if (base) rmSync(base, { recursive: true, force: true });
    base = undefined;
  });

  it.runIf(process.platform === "win32")("keeps a glob at a drive root absolute instead of drive-relative", () => {
    const { root } = parse(process.cwd());
    expect(normalizeScope([`${root}*.ts`], process.cwd())).toEqual([`${root.replace(/\\/g, "/")}*.ts`]);
  });

  it.runIf(process.platform !== "win32")("keeps scopes given through a symlinked project root inside the real root", () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "clai-scope-link-")));
    const real = join(base, "real");
    mkdirSync(join(real, "src"), { recursive: true });
    symlinkSync(real, join(base, "link"));
    const linked = normalizeScope(["src", "test/**/*.ts"], join(base, "link"));
    expect(linked).toEqual([join(real, "src"), `${join(real, "test").split(sep).join("/")}/**/*.ts`]);
    expect(scopeWithin(linked, real)).toBe(true);
    expect(scopeContains(linked, join(base, "link", "src", "x.ts"))).toBe(true);
    expect(scopeContains(linked, join(real, "src", "x.ts"))).toBe(true);
  });

  it.runIf(process.platform !== "win32")("refuses a shared file whose link cannot be resolved, and keeps new files", () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "clai-shared-link-")));
    const project = join(base, "project");
    mkdirSync(project);
    symlinkSync("../outside.txt", join(project, "dangling"));
    expect(() => normalizeSharedFiles(["dangling"], project)).toThrow(`shared file dangling does not resolve to a real path`);
    expect(normalizeSharedFiles(["notes/new.md"], project)).toEqual([join(project, "notes", "new.md")]);
  });

  it.runIf(process.platform !== "win32")("displays canonical scope entries relative to a linked alias of the root", () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "clai-scope-show-")));
    const real = join(base, "real");
    mkdirSync(join(real, "docs"), { recursive: true });
    symlinkSync(real, join(base, "link"));
    const alias = join(base, "link");
    expect(displayScope(normalizeScope(["docs", "."], alias), alias)).toEqual([".", "docs"]);
    expect(displayScope([join(alias, "src", "a.ts")], alias)).toEqual(["src/a.ts"]);
  });

  it.runIf(process.platform !== "win32")("canonicalizes raw scope entries given through a linked alias of the root", () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "clai-scope-raw-")));
    const real = join(base, "real");
    mkdirSync(join(real, "src"), { recursive: true });
    symlinkSync(real, join(base, "link"));
    const raw = Object.freeze([join(base, "link", "src"), `${join(base, "link", "test")}/**/*.ts`]);
    expect(scopeContains(raw, join(real, "src", "x.ts"))).toBe(true);
    expect(scopeContains(raw, join(real, "test", "unit", "x.ts"))).toBe(true);
    expect(scopeWithin(raw, real)).toBe(true);
    expect(scopesOverlap(raw, [join(real, "src", "x.ts")])).toBe(`${join(base, "link", "src")} ↔ ${join(real, "src", "x.ts")}`);
  });

  it("matches case-insensitively on macOS", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(scopeContains(scope("src/Auth"), join(root, "src/auth/x.ts"))).toBe(true);
    expect(scopesOverlap(scope("src/Auth"), scope("src/auth"))).toBeDefined();
  });

  it("treats NFC and NFD spellings as one path on macOS", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(scopesOverlap(scope("docs/caf\u00e9"), scope("docs/cafe\u0301"))).toBeDefined();
    expect(scopeContains(scope("docs/caf\u00e9"), join(root, "docs/cafe\u0301/menu.md"))).toBe(true);
  });

  it("stays case-sensitive on Linux outside case-insensitive mounts", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(scopeContains(scope("src/Auth"), join(root, "src/auth/x.ts"))).toBe(false);
  });
});
