import { buildHackerWorkerSystem } from "../src/agent/subagents/hacker-worker-core.js";
import { HACKER_PROFILES } from "../src/agent/subagents/hacker-profiles.js";
import { HACKER_ROLES } from "../src/agent/subagents/hacker-types.js";
import { buildChainGraph, type ChainFact } from "../src/agent/subagents/hacker-engines/chain-graph.js";
import { parseDebrief } from "../src/agent/subagents/hacker-engines/debrief-parser.js";
import { findingFingerprint } from "../src/agent/subagents/hacker-engines/finding-fingerprint.js";
import { GateConstantDetector } from "../src/agent/subagents/hacker-engines/gate-constant.js";
import { lintSubmission } from "../src/agent/subagents/hacker-engines/submission-linter.js";

const tokens = (text: string): number => Math.ceil(text.length / 4);

const findings = [
  { vulnClass: "idor", host: "api.example.test", method: "GET", routeTemplate: "/v1/users/123", param: "id", principal: "user-a" },
  { vulnClass: "IDOR", host: "API.example.test", method: "get", routeTemplate: "/v1/users/456", param: "id", principal: "user-a" },
  { vulnClass: "idor", host: "api.example.test", method: "GET", routeTemplate: "/v1/users/789", param: "id", principal: "user-a" },
  { vulnClass: "sqli", host: "api.example.test", method: "GET", routeTemplate: "/v1/search", param: "q", principal: "user-a" },
  { vulnClass: "security_headers", host: "api.example.test", method: "GET", routeTemplate: "/a", param: "", principal: "" },
  { vulnClass: "security_headers", host: "api.example.test", method: "POST", routeTemplate: "/b", param: "x", principal: "admin" },
];

const facts: ChainFact[] = [
  { id: "f1", vulnClass: "ssrf", host: "api.example.test", provenance: "confirmed", evidence: "e1" },
  { id: "f2", vulnClass: "privilege_escalation", host: "admin.example.test", provenance: "confirmed", evidence: "e2" },
  { id: "f3", vulnClass: "exposed_key", host: "cdn.example.test", provenance: "confirmed", evidence: "e3" },
  { id: "f4", vulnClass: "ssrf", host: "other.example.test", provenance: "inferred", evidence: "e4" },
];

const debrief = parseDebrief([
  "FALSIFIED_CLAIMS:", "- claim: no auth bypass | evidence: ex-1 | exchangeIds: ex-1",
  "OBSERVED_DELTAS:", "- delta: status changed | field: status | exchangeIds: ex-2",
  "ADJACENT_PIVOTS:", "- pivot: try admin host | reason: same auth | exchangeIds: ex-2",
  "SPINOFF_SURFACES:", "- admin.example.test", "CREATED_FILES:", "- runs/child/notes.md",
].join("\n"));

const detector = new GateConstantDetector();
let gateStop = false;
for (let index = 0; index < 5; index += 1) {
  gateStop = detector.observe({ host: "api.example.test", routeTemplate: "/login", status: 403, bodyHash: "same", inputKey: `input-${index}` }).stop;
}

const cleanLint = lintSubmission({ report: "HIGH\n\n## Summary\nCross-tenant invoice read with reproduced steps and impact." });
const defectiveLint = lintSubmission({ report: "HIGH\nLeaked /Users/alice/notes.md and Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig" });

const uniqueFingerprints = new Set(findings.map(findingFingerprint)).size;
const chains = buildChainGraph({ facts, capabilities: [] });
const fullTokens = HACKER_ROLES.map((role) => tokens(buildHackerWorkerSystem(role, { compact: false })));
const compactTokens = HACKER_ROLES.map((role) => tokens(buildHackerWorkerSystem(role, { compact: true })));
const toolCounts = HACKER_ROLES.map((role) => HACKER_PROFILES[role].tools.length);

const rows: readonly (readonly [string, string, string])[] = [
  ["metric", "legacy / solo", "orchestrated"],
  ["finding dedup (6 raw -> unique)", "6", String(uniqueFingerprints)],
  ["cross-host chains surfaced", "0", String(chains.unlockedChains.length)],
  ["constant-gate stop at 5 identical", "manual", gateStop ? "automatic" : "missed"],
  ["debrief parsed items", "prose only", String(debrief.falsifiedClaims.length + debrief.observedDeltas.length + debrief.adjacentPivots.length)],
  ["unscoped negatives flagged", "manual", String(debrief.unscopedNegatives.length)],
  ["submission lint clean/defective", "manual", `${cleanLint.ok ? "pass" : "fail"}/${defectiveLint.ok ? "pass" : "fail"}`],
  ["worker core tokens full (min-max)", "n/a", `${Math.min(...fullTokens)}-${Math.max(...fullTokens)}`],
  ["worker core tokens compact (min-max)", "n/a", `${Math.min(...compactTokens)}-${Math.max(...compactTokens)}`],
  ["role tool counts", "n/a", toolCounts.join("/")],
];

const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
for (const row of rows) console.log(row.map((cell, column) => cell.padEnd(widths[column]!)).join(" | "));
