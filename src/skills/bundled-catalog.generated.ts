import type { BundledSkillDefinition } from "./types.js";

export const BUNDLED_SKILLS: readonly BundledSkillDefinition[] = [
  {
    "name": "agent-browser",
    "description": "Default for operating a real browser, even mid-task. Open or navigate a site, click, fill forms, scroll, inspect JS-rendered content, take screenshots, or verify a web app, UI or localhost. Includes setup without npm. Not for static research or browser questions.",
    "digest": "94974a8c898d3af69a1e7f3d2b0f6c0ab4a4979e6ffa44ec70e0efcb49683cbd",
    "resources": [
      "references/setup.md",
      "scripts/install-agent-browser.ps1",
      "scripts/install-agent-browser.sh"
    ],
    "compatibility": "clai shell.exec on macOS, Linux or Windows. No Node.js or npm required."
  },
  {
    "name": "clai-superman-skill",
    "description": "Evidence-driven security operations, vulnerability research, pentesting and red teaming across web/API/JS, mobile, AD/identity, cloud, systems, wireless/IoT and AI/LLM agents. Use for security assessments, exploit validation, novel bug hunts, security code audits and incident/detection investigations; not routine development, ordinary debugging or simple security definitions.",
    "digest": "5cb7cf2f688bd683f9dc4f7b5606b8cf71f7ba405db33bca8f8a89108c9c3331",
    "resources": [
      "references/access-provisioning.md",
      "references/ai-agents.md",
      "references/bug-bounty-pipeline.md",
      "references/bug-bounty.md",
      "references/cloud-platform.md",
      "references/code-supply-chain.md",
      "references/coverage-accounting.md",
      "references/crypto-contracts.md",
      "references/disclosure.md",
      "references/duplicate-checking.md",
      "references/edge-waf.md",
      "references/enterprise-appliances.md",
      "references/evidence-reporting.md",
      "references/external-estate.md",
      "references/identity-ad.md",
      "references/mobile-client.md",
      "references/network-infra.md",
      "references/novel-research.md",
      "references/operations.md",
      "references/osint.md",
      "references/recon-surface.md",
      "references/red-team.md",
      "references/repair-contracts.md",
      "references/reverse-malware.md",
      "references/security-operations.md",
      "references/sources.md",
      "references/submission-gate.md",
      "references/sweep-methodology.md",
      "references/systems-protocols.md",
      "references/tooling-by-phase.md",
      "references/triage.md",
      "references/web-api-protocols.md",
      "references/web-api.md",
      "references/web-auth-session.md",
      "references/web-browser.md",
      "references/web-injection.md",
      "references/web-server-side.md",
      "references/web-spa-recon.md",
      "references/web-stacks.md",
      "references/wireless-iot-ot.md"
    ],
    "license": "MIT"
  }
];
