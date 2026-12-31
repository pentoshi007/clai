import { createHash } from "node:crypto";
import type { ProofBasis } from "../hacker-types.js";

export interface FindingIdentity {
  readonly vulnClass: string;
  readonly host: string;
  readonly method: string;
  readonly routeTemplate: string;
  readonly param: string;
  readonly principal: string;
}

export interface ProofStrength {
  readonly proofBasis: ProofBasis;
  readonly measuredImpact: string;
  readonly evidenceRefs: readonly string[];
}

export interface ProofComparison {
  readonly verdict: "DUP" | "DUP_BETTER";
  readonly reasons: readonly string[];
}

const SYSTEMIC_CLASSES: ReadonlySet<string> = new Set([
  "security_headers", "missing_headers", "tls_config", "cors_misconfig", "cookie_flags",
]);

export const PROOF_RANK: Readonly<Record<ProofBasis, number>> = {
  "executed-live": 3,
  "executed-lab": 2,
  "static-analysis-unexecuted": 1,
};

const normalize = (value: string): string => value.trim().toLowerCase();

export function normalizeRoute(route: string): string {
  return route
    .split("?")[0]!
    .replace(/\/+$/, "")
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, "/:id")
    .replace(/\/\d+(?=\/|$)/g, "/:id")
    .replace(/\/[0-9a-f]{16,}(?=\/|$)/gi, "/:id")
    .replace(/\/{2,}/g, "/") || "/";
}

export function findingFingerprint(identity: FindingIdentity): string {
  const vulnClass = normalize(identity.vulnClass);
  const systemic = SYSTEMIC_CLASSES.has(vulnClass);
  const tuple = systemic
    ? [vulnClass, normalize(identity.host), "systemic"]
    : [
        vulnClass,
        normalize(identity.host),
        normalize(identity.method || "GET"),
        normalizeRoute(identity.routeTemplate),
        normalize(identity.param),
        normalize(identity.principal),
      ];
  return createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
}

export function compareProofStrength(existing: ProofStrength, candidate: ProofStrength): ProofComparison {
  const existingRank = PROOF_RANK[existing.proofBasis];
  const candidateRank = PROOF_RANK[candidate.proofBasis];
  if (candidateRank < existingRank) return { verdict: "DUP", reasons: Object.freeze([]) };
  const reasons: string[] = [];
  if (candidateRank > existingRank) reasons.push("stronger proof basis");
  const knownRefs = new Set(existing.evidenceRefs);
  if (candidate.evidenceRefs.some((ref) => !knownRefs.has(ref))) reasons.push("more evidence refs");
  if (candidate.measuredImpact.trim() && !existing.measuredImpact.trim()) reasons.push("measured impact added");
  return reasons.length
    ? { verdict: "DUP_BETTER", reasons: Object.freeze(reasons) }
    : { verdict: "DUP", reasons: Object.freeze([]) };
}
