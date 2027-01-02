import { join } from "node:path";
import { readSafeFile } from "./atomic-store.js";
import type { EngagementType } from "./hacker-types.js";

const DECLARED_TYPE = /engagement_type\s*:\s*(bug_bounty|pentest|vapt|ctf|red_team)\b/i;
const BOUNTY_TERMS = /\bbug[\s_-]?bount(?:y|ies)\b|\bbounty (?:program|table)\b|\bpayouts?\b|\breward(?:s| table)\b/i;

function isEngagementType(value: string | undefined): value is EngagementType {
  return value === "bug_bounty" || value === "pentest" || value === "vapt" || value === "ctf" || value === "red_team";
}

export function engagementTypeAt(targetDir: string): EngagementType {
  const scopeText = readSafeFile(join(targetDir, "scope.md"), 16 * 1024) ?? "";
  const declared = DECLARED_TYPE.exec(scopeText)?.[1]?.toLowerCase();
  if (isEngagementType(declared)) return declared;
  return BOUNTY_TERMS.test(scopeText) ? "bug_bounty" : "pentest";
}
