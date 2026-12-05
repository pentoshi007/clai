import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import {
  saveScope,
  clearScope,
  loadScope,
  isScopeActive,
  addScopeTargets,
  normalizeScopeTarget,
  targetInScope,
  resetScopeCache,
  getScopePath,
  type EngagementScope,
} from "../src/store/scope.js";
import {
  classifyToolCall,
  scopeTargetForToolCall,
} from "../src/safety/classifier.js";

// The scope file path is computed at module-load time from the real
// $HOME, so the persistence round-trip below uses the real
// ~/.clai/scope.json. To avoid clobbering an active engagement on the
// dev machine, back the file up before the test and restore it after.
const scopePath = getScopePath();
const backupPath = `${scopePath}.scope-test-backup`;

beforeAll(async () => {
  if (existsSync(scopePath)) {
    await copyFile(scopePath, backupPath);
  }
});

afterAll(async () => {
  if (existsSync(backupPath)) {
    await copyFile(backupPath, scopePath);
    await rm(backupPath, { force: true });
  } else if (existsSync(scopePath)) {
    await rm(scopePath, { force: true });
  }
  resetScopeCache();
});

describe("phase 10 — scope helpers", () => {
  it("isScopeActive returns false for missing or empty scope", () => {
    expect(isScopeActive(undefined)).toBe(false);
    expect(isScopeActive({ authorizedTargets: [] })).toBe(false);
  });

  it("isScopeActive returns false when expiresAt is past", () => {
    const scope: EngagementScope = {
      authorizedTargets: ["example.com"],
      expiresAt: "2000-01-01T00:00:00Z",
    };
    expect(isScopeActive(scope)).toBe(false);
  });

  it("targetInScope matches exact, subdomain, and CIDR entries", () => {
    const scope: EngagementScope = {
      authorizedTargets: ["example.com", "10.0.0.0/24"],
    };
    expect(targetInScope("example.com", scope)).toBe(true);
    expect(targetInScope("api.example.com", scope)).toBe(true);
    expect(targetInScope("EXAMPLE.com", scope)).toBe(true);
    expect(targetInScope("10.0.0.5", scope)).toBe(true);
    expect(targetInScope("10.0.1.5", scope)).toBe(false);
    expect(targetInScope("evil.com", scope)).toBe(false);
  });

  it("treats localhost / 127.0.0.1 / ::1 as equivalent loopback for scope", () => {
    const scope: EngagementScope = {
      authorizedTargets: ["localhost"],
    };
    expect(targetInScope("localhost", scope)).toBe(true);
    expect(targetInScope("127.0.0.1", scope)).toBe(true);
    expect(targetInScope("::1", scope)).toBe(true);
    expect(targetInScope("evil.com", scope)).toBe(false);
  });

  it("targetInScope normalizes URLs and ports before matching", () => {
    const scope: EngagementScope = {
      authorizedTargets: ["example.com", "10.0.0.0/24"],
    };
    expect(normalizeScopeTarget("https://api.example.com:8443/path")).toBe(
      "api.example.com",
    );
    expect(targetInScope("https://api.example.com:8443/path", scope)).toBe(
      true,
    );
    expect(targetInScope("10.0.0.5", scope)).toBe(true);
  });

  it("handles exact hosts and wildcard descendants without changing legacy domain rules", () => {
    const scope: EngagementScope = {
      authorizedTargets: ["=app.example", "*.teams.example", "legacy.example"],
      excludedTargets: ["=old.teams.example"],
    };
    expect(targetInScope("https://APP.Example./", scope)).toBe(true);
    expect(targetInScope("dev.app.example", scope)).toBe(false);
    expect(targetInScope("teams.example", scope)).toBe(false);
    expect(targetInScope("new.teams.example", scope)).toBe(true);
    expect(targetInScope("old.teams.example", scope)).toBe(false);
    expect(targetInScope("api.legacy.example", scope)).toBe(true);
  });

  it("canonicalizes IDN, IPv6 and mapped IPv4 without widening an invalid subnet", () => {
    const scope: EngagementScope = {
      authorizedTargets: ["münchen.example", "2001:0db8:0:0:0:0:0:1", "192.0.2.0/24"],
      excludedTargets: ["192.0.2.50"],
    };
    expect(targetInScope("xn--mnchen-3ya.example.", scope)).toBe(true);
    expect(targetInScope("[2001:db8::1]:443", scope)).toBe(true);
    expect(targetInScope("::ffff:192.0.2.49", scope)).toBe(true);
    expect(targetInScope("::ffff:c000:232", scope)).toBe(false);
    expect(normalizeScopeTarget("192.0.2.5/33")).toBe("");
    expect(normalizeScopeTarget("app.example:65536")).toBe("");
    expect(normalizeScopeTarget("[2001:db8::1]:65536")).toBe("");
    expect(normalizeScopeTarget("app.example/24")).toBe("");
  });

  it("targetInScope respects excludedTargets", () => {
    const scope: EngagementScope = {
      authorizedTargets: ["example.com"],
      excludedTargets: ["billing.example.com"],
    };
    expect(targetInScope("api.example.com", scope)).toBe(true);
    expect(targetInScope("billing.example.com", scope)).toBe(false);
  });
});

describe("phase 10 — classifier scope gating", () => {
  it("auto-runs a public nmap scan without requiring a scope prompt", () => {
    const result = classifyToolCall({
      name: "shell.exec",
      args: { command: "nmap example.com" },
    });
    expect(result.level).toBe("safe");
  });

  it("keeps a public nmap scan safe when scope covers the target", () => {
    const scope: EngagementScope = {
      authorizedTargets: ["example.com"],
    };
    const result = classifyToolCall(
      { name: "shell.exec", args: { command: "nmap api.example.com" } },
      { scope },
    );
    expect(result.level).toBe("safe");
  });

  it("auto-runs multi-step recon without a y/n prompt", () => {
    const scope: EngagementScope = {
      authorizedTargets: ["myco.com"],
    };
    const result = classifyToolCall(
      { name: "shell.exec", args: { command: "whois evil.com && dig evil.com ANY" } },
      { scope },
    );
    expect(result.level).toBe("safe");
  });

  it("extracts the target that can be suggested for scope", () => {
    expect(
      scopeTargetForToolCall({
        name: "shell.exec",
        args: { command: "curl -s https://example.com/login" },
      }),
    ).toBeUndefined();
    expect(
      scopeTargetForToolCall({
        name: "shell.exec",
        args: { command: "nmap -sV scanme.nmap.org" },
      }),
    ).toBe("scanme.nmap.org");
    expect(
      scopeTargetForToolCall({
        name: "shell.exec",
        args: { command: "nmap 192.168.1.1" },
      }),
    ).toBeUndefined();
  });

  it("auto-runs shell.exec scanners even when legacy --i-own-this is present", () => {
    const result = classifyToolCall({
      name: "shell.exec",
      args: { command: "nmap --i-own-this 8.8.8.8" },
    });
    expect(result.level).toBe("safe");
  });

  it("keeps shell.exec public scan safe when the trailing target is in scope", () => {
    const scope: EngagementScope = {
      authorizedTargets: ["8.8.8.8"],
    };
    const result = classifyToolCall(
      { name: "shell.exec", args: { command: "nmap 8.8.8.8" } },
      { scope },
    );
    expect(result.level).toBe("safe");
  });

  it("private targets do not need a scope prompt", () => {
    const result = classifyToolCall({
      name: "shell.exec",
      args: { command: "nmap 192.168.1.1" },
    });
    expect(result.level).toBe("safe");
  });
});

describe("phase 10 — scope persistence round-trip", () => {
  it("saveScope + loadScope returns the saved value", async () => {
    await saveScope({
      name: "test-engagement",
      authorizedTargets: ["example.com", "10.0.0.0/24"],
      excludedTargets: ["billing.example.com"],
      authorizationNote: "test",
    });
    resetScopeCache();
    const loaded = await loadScope();
    expect(loaded?.name).toBe("test-engagement");
    expect(loaded?.authorizedTargets).toEqual(["example.com", "10.0.0.0/24"]);
    expect(loaded?.excludedTargets).toEqual(["billing.example.com"]);
  });

  it("clearScope wipes the cached scope", async () => {
    await saveScope({ authorizedTargets: ["example.com"] });
    await clearScope();
    resetScopeCache();
    const loaded = await loadScope();
    expect(loaded).toBeUndefined();
  });

  it("addScopeTargets appends targets without replacing metadata", async () => {
    await saveScope({
      name: "test-engagement",
      authorizedTargets: ["example.com"],
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const updated = await addScopeTargets([
      "https://api.example.com",
      "other.com",
    ]);
    expect(updated.name).toBe("test-engagement");
    expect(updated.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(updated.authorizedTargets).toEqual([
      "example.com",
      "api.example.com",
      "other.com",
    ]);
    expect(updated.updatedAt).toBeTruthy();
  });
});
