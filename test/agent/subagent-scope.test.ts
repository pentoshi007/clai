import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { displayScope, normalizeScope, scopeContains, scopesOverlap, scopeWithin } from "../../src/agent/subagents/scope.js";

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
