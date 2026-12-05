import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  addScopeTargets,
  addSessionScopeTargets,
  addSessionScopeRules,
  clearScope,
  clearSessionScope,
  getSessionScopePath,
  loadScope,
  loadScopeForSession,
  releaseSessionScope,
  replaceScopeTargets,
  replaceSessionScopeRules,
  replaceSessionScopeTargets,
  resetScopeCache,
  resetSessionScopeCache,
  saveSessionScope,
  targetInScope,
  type EngagementScope,
} from "../src/store/scope.js";

const SESSION_A = "sess-aaaa1111";
const SESSION_B = "sess-bbbb2222";

let scopeDir: string;

function scope(targets: string[]): EngagementScope {
  const now = new Date().toISOString();
  return { authorizedTargets: targets, createdAt: now, updatedAt: now };
}

async function targetsFor(sessionId: string | undefined): Promise<string[] | undefined> {
  return (await loadScopeForSession(sessionId))?.authorizedTargets;
}

beforeEach(async () => {
  scopeDir = mkdtempSync(join(tmpdir(), "clai-scope-bindings-"));
  process.env.CLAI_SCOPE_DIR = scopeDir;
  resetScopeCache();
  await clearScope();
  resetScopeCache();
});

afterEach(async () => {
  resetScopeCache();
  await clearScope();
  delete process.env.CLAI_SCOPE_DIR;
  await rm(scopeDir, { recursive: true, force: true });
});

describe("scope is bound to the session that set it", () => {
  it("does not leak a session's scope into another session", async () => {
    await saveSessionScope(SESSION_A, scope(["lab.example"]));
    expect(await targetsFor(SESSION_A)).toEqual(["lab.example"]);
    expect(await targetsFor(SESSION_B)).toBeUndefined();
  });

  it("keeps two sessions on independent target lists", async () => {
    await addSessionScopeTargets(SESSION_A, ["a.example"]);
    await addSessionScopeTargets(SESSION_B, ["b.example"]);
    await addSessionScopeTargets(SESSION_A, ["a2.example"]);

    expect((await targetsFor(SESSION_A))?.sort()).toEqual(["a.example", "a2.example"]);
    expect(await targetsFor(SESSION_B)).toEqual(["b.example"]);
  });

  it("survives a cache reset by reading the binding back from disk", async () => {
    await replaceSessionScopeTargets(SESSION_A, ["disk.example"]);
    resetSessionScopeCache();
    expect(await targetsFor(SESSION_A)).toEqual(["disk.example"]);
    expect(await targetsFor(SESSION_B)).toBeUndefined();
  });

  it("atomically adds both lists to one durable session without changing the default or its peers", async () => {
    await replaceScopeTargets(["default.example"], { excludedTargets: ["=no-contact.example"], allowedPorts: [443] });
    const lists = { authorizedTargets: ["=first.example"], excludedTargets: ["=blocked.first.example"] };
    await addSessionScopeRules(SESSION_A, lists);
    await expect(addSessionScopeRules(SESSION_A, { authorizedTargets: ["valid.example"], excludedTargets: ["192.0.2.1/33"] })).rejects.toThrow(/Invalid target/);
    resetScopeCache();
    expect(await loadScopeForSession(SESSION_A)).toMatchObject({
      authorizedTargets: ["default.example", "=first.example"],
      excludedTargets: ["=no-contact.example", "=blocked.first.example"],
      allowedPorts: [443],
    });
    expect(await loadScopeForSession(SESSION_B)).toEqual(await loadScope());
    expect(await loadScope()).toMatchObject({ authorizedTargets: ["default.example"], excludedTargets: ["=no-contact.example"] });
  });

  it.each([
    ["=https://API.EXAMPLE./status", "=api.example"],
    ["=münich.example", "=xn--mnich-kva.example"],
    ["*.LAB.example.", "*.lab.example"],
    ["192.0.2.5/24", "192.0.2.0/24"],
    ["2001:db8::5/64", "2001:db8::/64"],
    ["::ffff:192.0.2.5/120", "192.0.2.0/24"],
    ["192.0.2.5", "=192.0.2.5"],
    ["=2001:db8::5", "2001:db8::5/128"],
    ["127.0.0.1", "127.0.0.1"],
  ])("refuses a conflicting %s and %s without changing the saved file", async (included, excluded) => {
    await saveSessionScope(SESSION_A, scope(["=baseline.example"]));
    const path = getSessionScopePath(SESSION_A);
    const before = await readFile(path, "utf8");
    const lists = { authorizedTargets: [included], excludedTargets: [excluded] };
    await expect(addSessionScopeRules(SESSION_A, lists)).rejects.toThrow(/both In scope and Excluded/);
    await expect(replaceSessionScopeRules(SESSION_A, lists)).rejects.toThrow(/both In scope and Excluded/);
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("keeps prior conflicting files readable and permits narrower exclusions", async () => {
    const stored = { authorizedTargets: ["app.example"], excludedTargets: ["app.example"] };
    await writeFile(getSessionScopePath(SESSION_A), JSON.stringify({ version: 1, sessionId: SESSION_A, scope: stored }));
    const existing = await loadScopeForSession(SESSION_A);
    expect(existing).toEqual(stored);
    expect(targetInScope("app.example", existing!)).toBe(false);
    const repaired = await replaceSessionScopeRules(SESSION_A, { excludedTargets: ["=app.example"] });
    expect(targetInScope("app.example", repaired!)).toBe(false);
    expect(targetInScope("api.app.example", repaired!)).toBe(true);
  });

  it.each([
    ["192.0.2.5/24", "192.0.2.192/26", "192.0.2.201", "192.0.2.42"],
    ["2001:db8::/48", "2001:db8:0:1::/64", "2001:db8:0:1::1", "2001:db8:0:2::1"],
    ["127.0.0.1", "=127.0.0.1", "127.0.0.1", "::1"],
  ])("allows %s to retain access outside the narrower %s exclusion", async (included, excluded, denied, allowed) => {
    const saved = await saveSessionScope(SESSION_A, { authorizedTargets: [included], excludedTargets: [excluded] });
    expect(targetInScope(denied, saved!)).toBe(false);
    expect(targetInScope(allowed, saved!)).toBe(true);
  });

  it("does not lose exclusions when two appends target the same session", async () => {
    await Promise.all([
      addSessionScopeRules(SESSION_A, { authorizedTargets: ["*.lab.example"], excludedTargets: ["*.private.lab.example"] }),
      addSessionScopeRules(SESSION_A, { authorizedTargets: ["=portal.example"], excludedTargets: ["=admin.portal.example"] }),
    ]);
    resetScopeCache();
    expect(await loadScopeForSession(SESSION_A)).toMatchObject({
      authorizedTargets: expect.arrayContaining(["*.lab.example", "=portal.example"]),
      excludedTargets: expect.arrayContaining(["*.private.lab.example", "=admin.portal.example"]),
    });
  });

  it("writes one envelope file per session id", async () => {
    await saveSessionScope(SESSION_A, scope(["lab.example"]));
    const raw = JSON.parse(await readFile(getSessionScopePath(SESSION_A), "utf8")) as {
      version: number;
      sessionId: string;
      scope: EngagementScope | null;
    };
    expect(raw.version).toBe(1);
    expect(raw.sessionId).toBe(SESSION_A);
    expect(raw.scope?.authorizedTargets).toEqual(["lab.example"]);
  });

  it("keeps a path-hostile session id inside the scope directory", () => {
    const path = getSessionScopePath("../../escape/../id with spaces");
    expect(dirname(resolve(path))).toBe(resolve(scopeDir));
    expect(basename(path)).not.toContain("/");
  });
});

describe("global CLI scope only seeds unbound sessions", () => {
  it("is inherited by a session that never ran /scope", async () => {
    await replaceScopeTargets(["global.example"]);
    resetScopeCache();
    expect(await targetsFor(SESSION_A)).toEqual(["global.example"]);
    expect(await targetsFor(undefined)).toEqual(["global.example"]);
  });

  it("is ignored once the session has its own binding", async () => {
    await replaceScopeTargets(["global.example"]);
    resetScopeCache();
    await saveSessionScope(SESSION_A, scope(["session.example"]));
    expect(await targetsFor(SESSION_A)).toEqual(["session.example"]);
    expect(await targetsFor(SESSION_B)).toEqual(["global.example"]);
  });

  it("is not re-inherited after an explicit clear in that session", async () => {
    await replaceScopeTargets(["global.example"]);
    resetScopeCache();
    await addSessionScopeTargets(SESSION_A, ["session.example"]);
    await clearSessionScope(SESSION_A);

    expect(await targetsFor(SESSION_A)).toBeUndefined();
    resetSessionScopeCache();
    expect(await targetsFor(SESSION_A)).toBeUndefined();
    expect(await targetsFor(SESSION_B)).toEqual(["global.example"]);
  });

  it("stays untouched when a session writes its own scope", async () => {
    await replaceScopeTargets(["global.example"]);
    resetScopeCache();
    await replaceSessionScopeTargets(SESSION_A, ["session.example"]);
    resetScopeCache();
    expect((await loadScope())?.authorizedTargets).toEqual(["global.example"]);
  });

  it("still accepts CLI mutations while sessions are bound", async () => {
    await saveSessionScope(SESSION_A, scope(["session.example"]));
    await addScopeTargets(["global.example"]);
    resetScopeCache();
    expect((await loadScope())?.authorizedTargets).toEqual(["global.example"]);
    expect(await targetsFor(SESSION_A)).toEqual(["session.example"]);
  });
});

describe("session teardown releases the binding", () => {
  it("re-inherits the global default after the binding is released", async () => {
    await replaceScopeTargets(["global.example"]);
    resetScopeCache();
    await saveSessionScope(SESSION_A, scope(["session.example"]));
    expect(await targetsFor(SESSION_A)).toEqual(["session.example"]);

    await releaseSessionScope(SESSION_A);
    expect(await targetsFor(SESSION_A)).toEqual(["global.example"]);
  });

  it("is safe to release a session that never had a binding", async () => {
    await expect(releaseSessionScope("sess-never-bound")).resolves.toBeUndefined();
  });
});

describe("session scope mutators", () => {
  it("clears the binding when replace is given no usable targets", async () => {
    await addSessionScopeTargets(SESSION_A, ["a.example"]);
    expect(await replaceSessionScopeTargets(SESSION_A, ["   "])).toBeUndefined();
    expect(await targetsFor(SESSION_A)).toBeUndefined();
  });

  it("rejects an add with no usable targets", async () => {
    await expect(addSessionScopeTargets(SESSION_A, ["  "])).rejects.toThrow(/No valid targets/);
  });

  it("preserves createdAt across mutations and moves updatedAt forward", async () => {
    const first = await addSessionScopeTargets(SESSION_A, ["a.example"]);
    const second = await addSessionScopeTargets(SESSION_A, ["b.example"]);
    expect(second.createdAt).toBe(first.createdAt);
    expect(Date.parse(second.updatedAt!)).toBeGreaterThanOrEqual(Date.parse(first.updatedAt!));
  });

  it("drops a scope that carries no authorized targets", async () => {
    expect(await saveSessionScope(SESSION_A, scope([]))).toBeUndefined();
    expect(await targetsFor(SESSION_A)).toBeUndefined();
  });

  it("does not reuse a stale binding or fall back to the default on corruption", async () => {
    await replaceScopeTargets(["default.example"]);
    await saveSessionScope(SESSION_A, scope(["lab.example"]));
    expect(await targetsFor(SESSION_A)).toEqual(["lab.example"]);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(getSessionScopePath(SESSION_A), "{ not json", "utf8");
    expect(await loadScopeForSession(SESSION_A)).toMatchObject({ configurationError: true });
    resetSessionScopeCache();
    expect(await loadScopeForSession(SESSION_A)).toMatchObject({ configurationError: true });
    expect(await targetsFor(SESSION_B)).toEqual(["default.example"]);
    await saveSessionScope(SESSION_A, scope(["repaired.example"]));
    expect(await targetsFor(SESSION_A)).toEqual(["repaired.example"]);
  });

  it("does not turn an invalid target into a broader or disabled policy", async () => {
    const original = { ...scope(["=lab.example"]), allowedPorts: [443] };
    await saveSessionScope(SESSION_A, original);
    await expect(replaceSessionScopeTargets(SESSION_A, ["192.0.2.5/33"])).rejects.toThrow(/invalid target/i);
    await expect(addSessionScopeTargets(SESSION_A, ["test.example", "https://"])).rejects.toThrow(/invalid target/i);
    expect(await loadScopeForSession(SESSION_A)).toEqual(original);
    await replaceSessionScopeTargets(SESSION_A, ["next.example"]);
    expect(await loadScopeForSession(SESSION_A)).toMatchObject({ authorizedTargets: ["next.example"], allowedPorts: [443] });
  });

  it.each([{ expiresAt: "2026-02-31" }, { maxRate: Number.NaN }, { maxConcurrency: 0 }, { allowedPaths: ["/a/../b"] }])("rejects malformed restrictions: %j", async (invalid) => {
    await saveSessionScope(SESSION_A, scope(["good.example"]));
    await expect(saveSessionScope(SESSION_A, { ...scope(["bad.example"]), ...invalid })).rejects.toThrow();
    expect(await targetsFor(SESSION_A)).toEqual(["good.example"]);
  });
});
