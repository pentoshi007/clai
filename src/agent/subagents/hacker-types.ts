import type { Identity } from "../../identity.js";
import type { Mode } from "../../types.js";

export type HackerSubagentRole =
  | "hacker_recon"
  | "hacker_tester"
  | "hacker_reviewer"
  | "hacker_validator"
  | "hacker_reporter";

export type EngagementType = "bug_bounty" | "pentest" | "vapt" | "ctf" | "red_team";

export type OrchestrationPhase =
  | "entry_router"
  | "init"
  | "recon"
  | "recon_review"
  | "plan_partitions"
  | "testing"
  | "global_review"
  | "validation_gate"
  | "reporting"
  | "complete"
  | "partial_blocked"
  | "paused_by_user"
  | "followup_qa";

export type ReviewQueuePriority = 0 | 1 | 2 | 3;
export type ReviewVerdict = "accepted" | "reopen_recon" | "escalate" | "reject";

export type ReviewState = "queued" | "in_review" | "accepted" | "followup_sent" | "archived";

export type SurfaceLeaseMode = "read_only" | "mutating" | "disruptive";

export type PhaseLane = "standard" | "browser" | "disruptive_tail";

export type FindingSeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";

export type ProofBasis = "executed-live" | "executed-lab" | "static-analysis-unexecuted";

export type ValidationVerdict = "PASS" | "REJECTED" | "NEEDS-EVIDENCE" | "MERGED";

export interface TargetScopeClaim {
  readonly surfaceIds: readonly string[];
  readonly hosts: readonly string[];
  readonly routePrefixes: readonly string[];
  readonly vulnFamilies: readonly string[];
  readonly accountIds: readonly string[];
  readonly leaseMode: SurfaceLeaseMode;
  readonly requiresBrowser: boolean;
  readonly requiresOtpMail: boolean;
}

export interface ObservationScope {
  readonly host: string;
  readonly path: string;
  readonly method: string;
  readonly principal: string;
  readonly mode: string;
  readonly statusCode?: number | undefined;
  readonly untestedDimensions: readonly string[];
}

export interface DebriefClaim {
  readonly claim: string;
  readonly evidence: string;
  readonly exchangeIds: readonly string[];
  readonly observationScope?: ObservationScope | undefined;
}

export interface DebriefDelta {
  readonly delta: string;
  readonly field: string;
  readonly exchangeIds: readonly string[];
}

export interface DebriefPivot {
  readonly pivot: string;
  readonly reason: string;
  readonly host?: string | undefined;
  readonly surfaceId?: string | undefined;
  readonly exchangeIds: readonly string[];
}

export interface DebriefPayload {
  readonly falsifiedClaims: readonly DebriefClaim[];
  readonly observedDeltas: readonly DebriefDelta[];
  readonly adjacentPivots: readonly DebriefPivot[];
  readonly spinoffSurfaces: readonly string[];
  readonly createdFiles: readonly string[];
  readonly excludedEntries: number;
}

export interface SurfacePartition {
  readonly id: string;
  readonly title: string;
  readonly category: string;
  readonly priority: number;
  readonly targetScope: TargetScopeClaim;
  readonly requiredReferences: readonly string[];
  readonly brief: string;
  readonly status: "queued" | "assigned" | "completed" | "partial" | "blocked" | "skipped";
  readonly assignedChildId?: string | undefined;
  readonly dependsOn: readonly string[];
  readonly phaseLane: PhaseLane;
}

export interface ReviewQueueEntry {
  readonly key: string;
  readonly childId: string;
  readonly attempt: number;
  readonly role: HackerSubagentRole;
  readonly priority: ReviewQueuePriority;
  readonly reason: "critical_alert" | "auth_revoked" | "completed" | "partial" | "error";
  readonly state: ReviewState;
  readonly verdict?: ReviewVerdict;
  readonly enqueuedAt: number;
  readonly startedReviewAt?: number | undefined;
  readonly resolvedAt?: number | undefined;
  readonly summaryLine: string;
}

export interface FindingRecord {
  readonly id: string;
  readonly title?: string | undefined;
  readonly fingerprint: string;
  readonly vulnClass: string;
  readonly host: string;
  readonly method: string;
  readonly routeTemplate: string;
  readonly param: string;
  readonly principal: string;
  readonly severity: FindingSeverity;
  readonly proofBasis: ProofBasis;
  readonly measuredImpact: string;
  readonly evidenceRefs: readonly string[];
  readonly evidenceVersion: number;
  readonly reportEvidenceVersion?: number | undefined;
  readonly validationVerdict?: ValidationVerdict | undefined;
  readonly sourceChildId: string;
  readonly reportPath?: string | undefined;
  readonly submissionDir?: string | undefined;
}

export interface CapabilityEntry {
  readonly id: string;
  readonly verb: string;
  readonly object: string;
  readonly host: string;
  readonly evidence: string;
  readonly status: "held" | "required" | "closed";
  readonly sourceNodeId?: string | undefined;
}

export interface DeadEndEntry {
  readonly id: string;
  readonly intent: string;
  readonly vector: string;
  readonly host: string;
  readonly routeTemplate: string;
  readonly principal: string;
  readonly blocker: string;
  readonly unproven: boolean;
  readonly evidence: string;
  readonly reopenIf: string;
  readonly closedAt: number;
}

export interface FrontierCell {
  readonly key: string;
  readonly surfaceId: string;
  readonly host: string;
  readonly routeTemplate: string;
  readonly riskClass: string;
  readonly vector: string;
  readonly identity: string;
  readonly status: "open" | "covered" | "partial" | "blocked" | "waived";
  readonly epoch: number;
  readonly late: boolean;
  readonly evidence?: string | undefined;
  readonly reason?: string | undefined;
}

export interface ReviewerRoundRecord {
  readonly round: number;
  readonly reportPath: string;
  readonly gapsIssued: readonly string[];
  readonly resolvedGaps: readonly string[];
}

export interface OrchestrationState {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly targetDir: string;
  readonly engagementType: EngagementType;
  readonly phase: OrchestrationPhase;
  readonly reconRevisions: number;
  readonly reviewerRounds: number;
  readonly coverageEpoch: number;
  readonly maxConcurrent: number;
  readonly activeReviewKey?: string | undefined;
  readonly partitions: readonly SurfacePartition[];
  readonly reviewQueue: readonly ReviewQueueEntry[];
  readonly findings: readonly FindingRecord[];
  readonly capabilities: readonly CapabilityEntry[];
  readonly deadEnds: readonly DeadEndEntry[];
  readonly frontier: readonly FrontierCell[];
  readonly reviewerHistory: readonly ReviewerRoundRecord[];
  readonly updatedAt: number;
}

export interface HackerRoleReportContract {
  readonly role: HackerSubagentRole;
  readonly sections: readonly string[];
  readonly requiresDebrief: boolean;
  readonly requiresCitation: boolean;
}

export interface HackerOrchestrationConfig {
  readonly hackerOrchestration?: boolean | undefined;
  readonly maxConcurrentTesters?: number | undefined;
  readonly maxConcurrentReporters?: number | undefined;
  readonly maxReconRevisions?: number | undefined;
  readonly maxReviewerRounds?: number | undefined;
  readonly maxCoverageEpochs?: number | undefined;
  readonly maxReporterLintRetries?: number | undefined;
}

export const ORCHESTRATION_PHASES: readonly OrchestrationPhase[] = Object.freeze([
  "entry_router", "init", "recon", "recon_review", "plan_partitions", "testing",
  "global_review", "validation_gate", "reporting", "complete", "partial_blocked", "paused_by_user", "followup_qa",
]);

export const HACKER_ROLES: readonly HackerSubagentRole[] = Object.freeze([
  "hacker_recon",
  "hacker_tester",
  "hacker_reviewer",
  "hacker_validator",
  "hacker_reporter",
]);

export const HACKER_CALL_LIMITS: Readonly<Record<HackerSubagentRole, number>> = Object.freeze({
  hacker_recon: 400,
  hacker_tester: 300,
  hacker_reviewer: 200,
  hacker_validator: 150,
  hacker_reporter: 100,
});

export const HACKER_ROLE_DEFAULTS: Readonly<Record<HackerSubagentRole, { readonly effort: "high" | "max"; readonly maxToolCalls: number }>> = Object.freeze({
  hacker_recon: Object.freeze({ effort: "high", maxToolCalls: HACKER_CALL_LIMITS.hacker_recon }),
  hacker_tester: Object.freeze({ effort: "max", maxToolCalls: HACKER_CALL_LIMITS.hacker_tester }),
  hacker_reviewer: Object.freeze({ effort: "max", maxToolCalls: HACKER_CALL_LIMITS.hacker_reviewer }),
  hacker_validator: Object.freeze({ effort: "max", maxToolCalls: HACKER_CALL_LIMITS.hacker_validator }),
  hacker_reporter: Object.freeze({ effort: "high", maxToolCalls: HACKER_CALL_LIMITS.hacker_reporter }),
});

export const HACKER_ROLE_LABELS: Readonly<Record<HackerSubagentRole, string>> = Object.freeze({
  hacker_recon: "RECON",
  hacker_tester: "TEST",
  hacker_reviewer: "REV",
  hacker_validator: "VAL",
  hacker_reporter: "RPT",
});

export const HACKER_REPORT_SECTIONS: Readonly<Record<HackerSubagentRole, readonly string[]>> = Object.freeze({
  hacker_recon: Object.freeze(["summary", "surfaces", "discovery artifact", "files", "debrief"]),
  hacker_tester: Object.freeze(["summary", "findings", "coverage", "files", "debrief"]),
  hacker_reviewer: Object.freeze(["summary", "gaps", "chains", "duplicates", "debrief"]),
  hacker_validator: Object.freeze(["summary", "verdict", "evidence", "debrief"]),
  hacker_reporter: Object.freeze(["summary", "submission", "lint", "debrief"]),
});

export const HACKER_ROLE_REPORT_CONTRACTS: Readonly<Record<HackerSubagentRole, HackerRoleReportContract>> = Object.freeze({
  hacker_recon: Object.freeze({ role: "hacker_recon", sections: HACKER_REPORT_SECTIONS.hacker_recon, requiresDebrief: true, requiresCitation: false }),
  hacker_tester: Object.freeze({ role: "hacker_tester", sections: HACKER_REPORT_SECTIONS.hacker_tester, requiresDebrief: true, requiresCitation: false }),
  hacker_reviewer: Object.freeze({ role: "hacker_reviewer", sections: HACKER_REPORT_SECTIONS.hacker_reviewer, requiresDebrief: true, requiresCitation: true }),
  hacker_validator: Object.freeze({ role: "hacker_validator", sections: HACKER_REPORT_SECTIONS.hacker_validator, requiresDebrief: true, requiresCitation: true }),
  hacker_reporter: Object.freeze({ role: "hacker_reporter", sections: HACKER_REPORT_SECTIONS.hacker_reporter, requiresDebrief: true, requiresCitation: false }),
});

export const HACKER_ORCHESTRATION_DEFAULTS = Object.freeze({
  maxConcurrentTesters: 3,
  maxConcurrentReporters: 3,
  maxReconRevisions: 3,
  maxReviewerRounds: 3,
  maxCoverageEpochs: 3,
  maxReporterLintRetries: 1,
  maxConcurrentRecon: 1,
  maxConcurrentReviewer: 1,
  maxConcurrentValidator: 3,
});

export function isHackerRole(value: unknown): value is HackerSubagentRole {
  return typeof value === "string" && (HACKER_ROLES as readonly string[]).includes(value);
}

export function isHackerOrchestrationActive(input: {
  readonly identity: Identity;
  readonly mode: Mode;
  readonly isPlanMode: boolean;
  readonly orchestrationEnabled: boolean;
  readonly featureEnabled: boolean;
}): boolean {
  return (
    input.featureEnabled &&
    input.identity === "hacker" &&
    input.mode === "agent" &&
    !input.isPlanMode &&
    input.orchestrationEnabled
  );
}

export class SubagentAdmissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubagentAdmissionError";
  }
}

export function findingNumber(value: string): number | undefined {
  const match = /^F-(\d+)(?:-|$)/i.exec(value.trim());
  return match ? Number(match[1]) : undefined;
}

export function ownsSurfaceFileName(role: HackerSubagentRole, ownedSurfaceIds: readonly string[], fileName: string): boolean {
  if (!fileName.toLowerCase().endsWith(".md")) return false;
  const stem = fileName.slice(0, -3).toLowerCase();
  const keys = ownedSurfaceIds.map((id) => id.trim().toLowerCase()).filter(Boolean);
  const wildcard = keys.some((key) => key === "*" || key === "estate" || key === "all");
  if (role === "hacker_recon" && (!keys.length || wildcard)) return stem.startsWith("s-");
  return keys.some((key) => stem === key || stem.startsWith(`${key}-`));
}

export function emptyTargetScope(): TargetScopeClaim {
  return Object.freeze({
    surfaceIds: Object.freeze([]),
    hosts: Object.freeze([]),
    routePrefixes: Object.freeze([]),
    vulnFamilies: Object.freeze([]),
    accountIds: Object.freeze([]),
    leaseMode: "read_only",
    requiresBrowser: false,
    requiresOtpMail: false,
  });
}
