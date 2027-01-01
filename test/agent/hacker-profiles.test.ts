import { describe, expect, it } from "vitest";
import { HACKER_PROFILES } from "../../src/agent/subagents/hacker-profiles.js";
import { buildHackerWorkerSystem, HACKER_ROLE_DELTAS, HACKER_ROLE_POLICIES, HACKER_WORKER_REMINDER, SKILL_MD_CORE, SKILL_MD_CORE_CONDENSED } from "../../src/agent/subagents/hacker-worker-core.js";
import { hackerToolsForRoute, HACKER_ROLE_TOOL_NAMES } from "../../src/agent/subagents/hacker-tools.js";
import { HACKER_REPORT_SECTIONS, HACKER_ROLES } from "../../src/agent/subagents/hacker-types.js";

const FORBIDDEN = [/turn\.end/i, /worktree/i, /mainRoot/, /subagent\.integrate/];

describe("hacker worker profiles", () => {
  it("builds a byte-identical static system prompt per role", () => {
    for (const role of HACKER_ROLES) {
      const first = buildHackerWorkerSystem(role, { compact: false });
      const second = buildHackerWorkerSystem(role, { compact: false });
      expect(first).toBe(second);
      expect(HACKER_PROFILES[role].system).toBe(first);
      expect(HACKER_PROFILES[role].compactSystem).toBe(buildHackerWorkerSystem(role, { compact: true }));
    }
    expect(HACKER_PROFILES.hacker_tester.system).not.toBe(HACKER_PROFILES.hacker_recon.system);
  });

  it("layers shared contract, hacker core, SKILL.md core, role delta and policies without forbidden leaks", () => {
    for (const role of HACKER_ROLES) {
      const system = HACKER_PROFILES[role].system;
      expect(system).toContain("# SHARED OPERATING CONTRACT");
      expect(system).toContain("# HACKER CORE");
      expect(system).toContain(SKILL_MD_CORE);
      expect(system).toContain(HACKER_ROLE_DELTAS[role]);
      expect(system).toContain(HACKER_ROLE_POLICIES[role]);
      for (const pattern of FORBIDDEN) expect(system, `${role} ${pattern}`).not.toMatch(pattern);
      expect(system).toContain("Status: complete");
      expect(system).toMatch(/debrief/i);
    }
    expect(HACKER_WORKER_REMINDER).not.toMatch(/turn\.end/i);
  });

  it("provides a compact variant with the condensed skill core", () => {
    for (const role of HACKER_ROLES) {
      const compact = HACKER_PROFILES[role].compactSystem;
      expect(compact.length).toBeLessThan(HACKER_PROFILES[role].system.length);
      expect(compact).toContain(SKILL_MD_CORE_CONDENSED);
      expect(compact).not.toContain("| Observed problem | Reference |");
      for (const pattern of FORBIDDEN) expect(compact, `${role} ${pattern}`).not.toMatch(pattern);
    }
  });

  it("includes compact, invalid and checkpoint strings for every role", () => {
    for (const role of HACKER_ROLES) {
      const profile = HACKER_PROFILES[role];
      expect(profile.mode).toBe("research");
      expect(profile.role).toBe(role);
      expect(profile.compact.length).toBeGreaterThan(20);
      expect(profile.invalid.length).toBeGreaterThan(20);
      expect(profile.checkpoint).toContain("Untrusted progress checkpoint");
      expect(profile.toolNames).toBe(HACKER_ROLE_TOOL_NAMES[role]);
      expect(profile.tools.every((tool) => profile.toolNames.has(tool.name))).toBe(true);
    }
  });

  it("includes the role report sections in each role delta", () => {
    for (const role of HACKER_ROLES) {
      for (const section of HACKER_REPORT_SECTIONS[role]) {
        const heading = `## ${section.replace(/\b\w/g, (char) => char.toUpperCase())}`;
        expect(HACKER_ROLE_DELTAS[role]).toContain(heading);
      }
    }
  });
});

describe("hacker route tool catalogs", () => {
  it.each(HACKER_ROLES)("advertises the parent mailbox once to %s", role => {
    const { tools } = hackerToolsForRoute(role, "openai", "gpt-5");
    expect(tools.filter(tool => tool.name === "main.send")).toHaveLength(1);
    expect(new Set(tools.map(tool => tool.name)).size).toBe(tools.length);
  });

  it("gates image.view by route vision support", () => {
    const vision = hackerToolsForRoute("hacker_tester", "openai", "gpt-5");
    expect(vision.toolNames.has("image.view")).toBe(true);
    const textOnly = hackerToolsForRoute("hacker_tester", "openai", "gpt-3.5-turbo");
    expect(textOnly.toolNames.has("image.view")).toBe(false);
    expect(textOnly.tools.some((tool) => tool.name === "image.view")).toBe(false);
    expect(textOnly.toolNames.has("image.ocr")).toBe(true);
  });
});
