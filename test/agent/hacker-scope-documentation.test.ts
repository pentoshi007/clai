import { describe, expect, it } from "vitest";
import { HACKER_ORCHESTRATION_OVERLAY } from "../../src/agent/subagents/hacker-orchestrator-prompt.js";
import { HACKER_CORE } from "../../src/agent/subagents/hacker-worker-core.js";
import { renderAgentSystemPrompt, renderCompactAgentSystemPrompt } from "../../src/prompts/index.js";
import { BUNDLED_SKILL_FILES } from "../../src/skills/bundled-content.generated.js";

const GUIDELINES = [
  "in-scope and out-of-scope",
  "exclusions",
  "expected/payable findings",
  "relevancy guidelines",
  "submission guidelines",
];

const prompts = {
  full: renderAgentSystemPrompt("fs.read", { identity: "hacker", subagents: false }),
  compact: renderCompactAgentSystemPrompt("fs.read", { identity: "hacker", subagents: false }),
  orchestrator: HACKER_ORCHESTRATION_OVERLAY,
  worker: HACKER_CORE,
};

const skill = BUNDLED_SKILL_FILES["clai-superman-skill"]!;

describe("hacker scope documentation", () => {
  it("tells every hacker prompt to record all program guidelines in scope.md", () => {
    for (const [name, prompt] of Object.entries(prompts)) {
      expect(prompt, name).toContain("scope.md");
      for (const phrase of GUIDELINES) expect(prompt, `${name}: ${phrase}`).toContain(phrase);
    }
  });

  it("keeps the same scope.md guidance in the bundled skill core and references", () => {
    expect(skill["SKILL.md"]).toContain("scope.md");
    for (const phrase of GUIDELINES) expect(skill["SKILL.md"], `SKILL.md: ${phrase}`).toContain(phrase);
    for (const name of ["references/operations.md", "references/recon-surface.md", "references/sweep-methodology.md"]) {
      const text = skill[name]!;
      expect(text, name).toContain("scope.md");
      for (const phrase of GUIDELINES) expect(text, `${name}: ${phrase}`).toContain(phrase);
    }
    const bounty = skill["references/bug-bounty.md"]!;
    expect(bounty).toContain("scope.md");
    expect(bounty.toLowerCase()).toContain("relevancy guidelines");
    expect(bounty.toLowerCase()).toContain("submission guidelines");
  });
});
