import { basename, join } from "node:path";
import { bundledSkillMetas, materializeBundledSkill } from "../../skills/bundled.js";
import type { EngagementType, HackerSubagentRole } from "./hacker-types.js";

const SUPERMAN_SKILL = "clai-superman-skill";

const RECON_BASE = ["operations.md", "recon-surface.md", "tooling-by-phase.md"] as const;
const TESTER_BASE = ["operations.md", "sweep-methodology.md", "coverage-accounting.md", "tooling-by-phase.md"] as const;
const REVIEWER_REFS = ["operations.md", "coverage-accounting.md", "evidence-reporting.md", "duplicate-checking.md", "bug-bounty-pipeline.md", "triage.md"] as const;
const VALIDATOR_REFS = ["evidence-reporting.md", "submission-gate.md", "duplicate-checking.md", "triage.md", "bug-bounty-pipeline.md"] as const;
const REPORTER_REFS = ["evidence-reporting.md", "submission-gate.md", "disclosure.md", "duplicate-checking.md", "sources.md"] as const;

const ENGAGEMENT_REFS: Partial<Record<EngagementType, readonly string[]>> = {
  bug_bounty: ["bug-bounty.md", "bug-bounty-pipeline.md"],
};

const RECON_TAG_REFS: Readonly<Record<string, readonly string[]>> = {
  spa: ["web-spa-recon.md"],
  external_estate: ["external-estate.md", "osint.md"],
  auth_needed: ["access-provisioning.md"],
};

const SURFACE_REFS: Readonly<Record<string, readonly string[]>> = {
  web_api: ["web-api.md"],
  rest: ["web-api.md"],
  graphql: ["web-api-protocols.md"],
  grpc: ["web-api-protocols.md"],
  ws: ["web-api-protocols.md"],
  auth: ["web-auth-session.md", "access-provisioning.md"],
  oauth: ["web-auth-session.md", "access-provisioning.md"],
  saml: ["web-auth-session.md", "access-provisioning.md"],
  jwt: ["web-auth-session.md", "access-provisioning.md"],
  mfa: ["web-auth-session.md", "access-provisioning.md"],
  injection: ["web-injection.md"],
  sqli: ["web-injection.md"],
  ssti: ["web-injection.md"],
  xxe: ["web-injection.md"],
  lfi: ["web-injection.md"],
  deser: ["web-injection.md"],
  xss: ["web-browser.md"],
  dom: ["web-browser.md"],
  csrf: ["web-browser.md"],
  cors: ["web-browser.md"],
  ssrf: ["web-server-side.md"],
  upload: ["web-server-side.md"],
  cache: ["web-server-side.md"],
  smuggling: ["web-server-side.md"],
  race: ["web-server-side.md"],
  nextjs: ["web-stacks.md"],
  spring: ["web-stacks.md"],
  laravel: ["web-stacks.md"],
  aspnet: ["web-stacks.md"],
  waf: ["edge-waf.md"],
  cdn: ["edge-waf.md"],
  edge: ["edge-waf.md"],
  ad: ["identity-ad.md"],
  pki: ["identity-ad.md"],
  sso: ["identity-ad.md"],
  cloud: ["cloud-platform.md"],
  k8s: ["cloud-platform.md"],
  container: ["cloud-platform.md"],
  network: ["network-infra.md"],
  dns: ["network-infra.md"],
  mail: ["network-infra.md"],
  appliance: ["enterprise-appliances.md"],
  vpn: ["enterprise-appliances.md"],
  vcenter: ["enterprise-appliances.md"],
  sharepoint: ["enterprise-appliances.md"],
  systems: ["systems-protocols.md"],
  native: ["systems-protocols.md"],
  mobile: ["mobile-client.md"],
  apk: ["mobile-client.md"],
  ios: ["mobile-client.md"],
  desktop: ["mobile-client.md"],
  wireless: ["wireless-iot-ot.md"],
  ble: ["wireless-iot-ot.md"],
  iot: ["wireless-iot-ot.md"],
  firmware: ["wireless-iot-ot.md"],
  ot: ["wireless-iot-ot.md"],
  ai: ["ai-agents.md"],
  llm: ["ai-agents.md"],
  rag: ["ai-agents.md"],
  mcp: ["ai-agents.md"],
  agent: ["ai-agents.md"],
  source: ["code-supply-chain.md"],
  cicd: ["code-supply-chain.md"],
  supply_chain: ["code-supply-chain.md"],
  crypto: ["crypto-contracts.md"],
  web3: ["crypto-contracts.md"],
  smart_contract: ["crypto-contracts.md"],
  red_team: ["red-team.md"],
  c2: ["red-team.md"],
  binary: ["reverse-malware.md"],
  re: ["reverse-malware.md"],
  malware: ["reverse-malware.md"],
  novel: ["novel-research.md"],
  fuzz: ["novel-research.md"],
  secops: ["security-operations.md"],
  incident: ["security-operations.md"],
};

export const EXCLUDED_REFERENCES: readonly string[] = Object.freeze(["setup-inventory.md", "repair-contracts.md"]);

const normalizeTag = (tag: string): string => tag.trim().toLowerCase().replace(/[-\s]+/g, "_");

const unique = (names: readonly string[]): readonly string[] => Object.freeze([...new Set(names)]);

export function resolveRequiredReferences(
  role: HackerSubagentRole,
  engagementType: EngagementType,
  surfaceTags: readonly string[] = [],
): readonly string[] {
  if (role === "hacker_reviewer") return unique(REVIEWER_REFS);
  if (role === "hacker_validator") return unique(VALIDATOR_REFS);
  if (role === "hacker_reporter") return unique(REPORTER_REFS);
  const tags = surfaceTags.map(normalizeTag);
  if (role === "hacker_recon") {
    const tagRefs = tags.flatMap((tag) => RECON_TAG_REFS[tag] ?? []);
    return unique([...RECON_BASE, ...(ENGAGEMENT_REFS[engagementType] ?? []), ...tagRefs]);
  }
  const surfaceRefs = tags.flatMap((tag) => SURFACE_REFS[tag] ?? []);
  return unique([...TESTER_BASE, ...surfaceRefs]);
}

export function allRoutedReferences(): readonly string[] {
  const routed = [
    ...RECON_BASE, ...TESTER_BASE, ...REVIEWER_REFS, ...VALIDATOR_REFS, ...REPORTER_REFS,
    ...Object.values(ENGAGEMENT_REFS).flat(), ...Object.values(RECON_TAG_REFS).flat(), ...Object.values(SURFACE_REFS).flat(),
  ];
  return unique(routed);
}

export function supermanSkillMeta() {
  return bundledSkillMetas().find((meta) => meta.name === SUPERMAN_SKILL);
}

export function supermanReferencePath(name: string): string | undefined {
  const meta = supermanSkillMeta();
  return meta ? join(meta.dir, "references", name) : undefined;
}

export async function ensureSupermanSkillMaterialized(): Promise<void> {
  const meta = supermanSkillMeta();
  if (meta) await materializeBundledSkill(meta);
}

const KNOWN_REFERENCES: ReadonlySet<string> = new Set([...allRoutedReferences(), ...EXCLUDED_REFERENCES]);

export function referenceName(path: string): string | undefined {
  const name = basename(path.trim());
  return KNOWN_REFERENCES.has(name) ? name : undefined;
}

export interface ReferenceReadCoverage {
  readonly start: number;
  readonly end: number;
  readonly total: number;
  readonly complete: boolean;
}

const normalizedReferenceName = (value: string): string => referenceName(value) ?? basename(value.trim());

export function missingReferencesForProbe(required: readonly string[], readSet: ReadonlySet<string>): readonly string[] {
  const read = new Set([...readSet].map(normalizedReferenceName));
  const missing = required.map(normalizedReferenceName).filter((name, index, all) => !read.has(name) && all.indexOf(name) === index);
  return Object.freeze(missing);
}

function mergeIntervals(existing: readonly [number, number][], start: number, end: number): { ranges: [number, number][]; contiguousEnd: number } {
  const sorted = [...existing, [start, end] as [number, number]].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [from, to] of sorted) {
    const last = merged.at(-1);
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  let contiguousEnd = 0;
  for (const [from, to] of merged) {
    if (from > contiguousEnd + 1) break;
    contiguousEnd = Math.max(contiguousEnd, to);
  }
  return { ranges: merged, contiguousEnd };
}

export class HackerReferenceGate {
  private readonly read = new Set<string>();
  private readonly ranges = new Map<string, [number, number][]>();

  constructor(initial: readonly string[] = []) {
    for (const name of initial) this.read.add(normalizedReferenceName(name));
  }

  recordRead(path: string, full: boolean | ReferenceReadCoverage): void {
    if (!full) return;
    const name = referenceName(path);
    if (!name || this.read.has(name)) return;
    if (full === true) {
      this.read.add(name);
      return;
    }
    if (full.end < full.start || full.start < 1) return;
    const merged = mergeIntervals(this.ranges.get(name) ?? [], full.start, full.end);
    this.ranges.set(name, merged.ranges);
    if (full.total > 0 && merged.contiguousEnd >= full.total) {
      this.read.add(name);
      this.ranges.delete(name);
    }
  }

  missing(required: readonly string[]): readonly string[] {
    return missingReferencesForProbe(required, this.read);
  }

  hasAll(required: readonly string[]): boolean {
    return this.missing(required).length === 0;
  }

  snapshot(): readonly string[] {
    return Object.freeze([...this.read]);
  }
}
