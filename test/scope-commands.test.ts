import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerScopeCommands } from "../src/commands/scope.js";
import { clearScope, loadScope, loadScopeForSession, resetScopeCache } from "../src/store/scope.js";

async function runScope(...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerScopeCommands(program);
  await program.parseAsync(["scope", ...args], { from: "user" });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await clearScope();
});

describe("scope CLI", () => {
  it("adds in-scope and excluded entries in one session-bound command", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runScope("add", "--session", "scope-command-session", "--targets", "=app.example", "--exclude", "=billing.app.example");
    resetScopeCache();
    expect(await loadScopeForSession("scope-command-session")).toMatchObject({
      authorizedTargets: ["=app.example"], excludedTargets: ["=billing.app.example"],
    });
    expect(await loadScopeForSession("one-shot-other-session")).toBeUndefined();
    expect(await loadScope()).toBeUndefined();
  });

  it("refuses a rule already in the other list on new and add without overwriting the scope", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runScope("new", "--targets", "*.lab.example", "--exclude", "=private.lab.example");
    const prior = await loadScope();
    await expect(runScope("add", "--targets", "=PRIVATE.LAB.EXAMPLE.", "--exclude", "=other.example")).rejects.toThrow(/both In scope and Excluded/);
    await expect(runScope("new", "--targets", "app.example", "--exclude", "APP.example.")).rejects.toThrow(/both In scope and Excluded/);
    expect(await loadScope()).toEqual(prior);
  });

  it("accepts authentication and exposes port, method and path restrictions", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runScope("new", "--targets", "=LAB.EXAMPLE.,*.apps.example", "--exclude", "=admin.apps.example", "--phases", "recon,authentication", "--ports", "443,8443", "--paths", "/audit,/health", "--methods", "get,head", "--max-rate", "0.5");
    await runScope("add", "extra.example");
    await runScope("add", "--targets", "192.0.2.4");
    expect(await loadScope()).toMatchObject({
      authorizedTargets: ["=lab.example", "*.apps.example", "extra.example", "192.0.2.4"],
      excludedTargets: ["=admin.apps.example"],
      allowedPhases: ["recon", "authentication"],
      allowedPorts: [443, 8443],
      allowedPaths: ["/audit", "/health"],
      allowedMethods: ["GET", "HEAD"],
      maxRate: 0.5,
    });
  });

  it.each([
    ["--phases", "reconn"],
    ["--expires", "tomorrow"],
    ["--max-concurrency", "2.5"],
    ["--max-rate", "12requests"],
    ["--ports", "65536"],
    ["--paths", "https://lab.example/audit"],
  ])("rejects invalid restrictions without rewriting the existing scope (%s)", async (flag, value) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runScope("new", "--targets", "=existing.example", "--phases", "recon");
    const original = await loadScope();
    await expect(runScope("new", "--targets", "other.example", flag, value)).rejects.toThrow(/invalid/i);
    expect(await loadScope()).toEqual(original);
  });
});
