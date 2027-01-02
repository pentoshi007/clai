import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendJsonlLine, ensurePrivateDir, readSafeFile, writeAtomicBytes, writeAtomicText } from "./atomic-store.js";
import { compareProofStrength, findingFingerprint, PROOF_RANK } from "./hacker-engines/finding-fingerprint.js";
import type { CapabilityEntry, DeadEndEntry, FindingRecord, FindingSeverity, FrontierCell, OrchestrationState, ProofBasis } from "./hacker-types.js";
import type { OrchestrationStore } from "./orchestration-store.js";

export interface FindingDraft {
  readonly vulnClass: string;
  readonly host: string;
  readonly method: string;
  readonly routeTemplate: string;
  readonly param: string;
  readonly principal: string;
  readonly severity: FindingRecord["severity"];
  readonly proofBasis: FindingRecord["proofBasis"];
  readonly measuredImpact: string;
  readonly evidenceRefs: readonly string[];
  readonly title?: string | undefined;
}

export interface EvidenceBlob {
  readonly name: string;
  readonly content: string | Buffer;
}

export interface MergeInput {
  readonly store: OrchestrationStore;
  readonly childId: string;
  readonly attempt: number;
  readonly sessionId?: string | undefined;
  readonly findings?: readonly FindingDraft[] | undefined;
  readonly evidence?: readonly EvidenceBlob[] | undefined;
  readonly deadEnds?: readonly DeadEndEntry[] | undefined;
  readonly capabilities?: readonly CapabilityEntry[] | undefined;
  readonly frontier?: readonly FrontierCell[] | undefined;
  readonly rebuildSurfaces?: boolean | undefined;
  readonly noteWrite?: NoteWrite | undefined;
}

type NoteWrite = (path: string) => void;

export interface MergeReceipt {
  readonly childId: string;
  readonly assigned: readonly { readonly id: string; readonly fingerprint: string; readonly status: "new" | "merged" | "upgraded" }[];
  readonly evidenceIndexed: number;
  readonly staleReports: readonly string[];
  readonly surfacesIndexed: number;
}

const SEVERITY_RANK: Readonly<Record<FindingSeverity, number>> = {
  INFO: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4,
};

const MAX_SHARD_DRAFTS = 128;
const MAX_SHARD_FILES = 256;
const MAX_SINGLE_BLOB_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BLOB_BYTES = 64 * 1024 * 1024;

const slug = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "finding";

const sha256 = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

function defaultState(store: OrchestrationStore, sessionId = ""): OrchestrationState {
  return {
    schemaVersion: 1, sessionId, targetDir: store.targetDir, engagementType: "pentest", phase: "testing",
    reconRevisions: 0, reviewerRounds: 0, coverageEpoch: 0, maxConcurrent: 3,
    partitions: [], reviewQueue: [], findings: [], capabilities: [], deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: Date.now(),
  };
}

function nextFindingNumber(findings: readonly FindingRecord[]): number {
  return findings.reduce((max, finding) => {
    const match = /^F-(\d+)/i.exec(finding.id);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0) + 1;
}

function findingId(number: number): string {
  return `F-${String(number).padStart(2, "0")}`;
}

function findingMarkdown(record: FindingRecord, draft: FindingDraft): string {
  return [
    `# ${record.id} — ${record.title ?? draft.title ?? draft.vulnClass}`,
    "",
    `- Severity: ${record.severity}`,
    `- Fingerprint: ${record.fingerprint}`,
    `- Host: ${record.host}`,
    `- Route: ${record.method} ${record.routeTemplate}`,
    `- Parameter: ${record.param || "n/a"}`,
    `- Principal: ${record.principal || "n/a"}`,
    `- Proof basis: ${record.proofBasis}`,
    `- Evidence version: ${record.evidenceVersion}`,
    `- Source child: ${record.sourceChildId}`,
    "",
    "## Measured impact",
    record.measuredImpact || "Not recorded.",
    "",
    "## Evidence refs",
    ...(record.evidenceRefs.length ? record.evidenceRefs.map((ref) => `- ${ref}`) : ["- none"]),
    "",
  ].join("\n");
}

function readIndexedHashes(indexPath: string): Set<string> {
  const known = new Set<string>();
  if (!existsSync(indexPath)) return known;
  for (const line of readFileSyncLines(indexPath)) {
    try {
      const entry = JSON.parse(line) as { sha256?: string };
      if (entry.sha256) known.add(entry.sha256);
    } catch {
    }
  }
  return known;
}

function indexEvidence(store: OrchestrationStore, blobs: readonly EvidenceBlob[], noteWrite: NoteWrite): number {
  const indexPath = join(store.targetDir, "evidence", "index.jsonl");
  const known = readIndexedHashes(indexPath);
  let indexed = 0;
  for (const blob of blobs) {
    const digest = sha256(blob.content);
    if (known.has(digest)) continue;
    const safeName = blob.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96) || "capture";
    const relative = `evidence/${digest.slice(0, 12)}-${safeName}`;
    writeAtomicBytes(join(store.targetDir, relative), blob.content);
    noteWrite(join(store.targetDir, relative));
    appendJsonlLine(indexPath, { sha256: digest, path: relative, name: safeName, bytes: Buffer.byteLength(blob.content), at: Date.now() });
    noteWrite(indexPath);
    known.add(digest);
    indexed += 1;
  }
  return indexed;
}

function readFileSyncLines(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function newFindingRecord(fingerprint: string, draft: FindingDraft, childId: string, number: number): FindingRecord {
  return Object.freeze({
    id: findingId(number), ...(draft.title ? { title: draft.title } : {}), fingerprint,
    vulnClass: draft.vulnClass, host: draft.host, method: draft.method, routeTemplate: draft.routeTemplate,
    param: draft.param, principal: draft.principal, severity: draft.severity, proofBasis: draft.proofBasis,
    measuredImpact: draft.measuredImpact, evidenceRefs: Object.freeze([...draft.evidenceRefs]), evidenceVersion: 1, sourceChildId: childId,
  });
}

function upgradedFindingRecord(existing: FindingRecord, draft: FindingDraft): FindingRecord {
  const candidateStronger = PROOF_RANK[draft.proofBasis] > PROOF_RANK[existing.proofBasis];
  const severity = SEVERITY_RANK[draft.severity] > SEVERITY_RANK[existing.severity] ? draft.severity : existing.severity;
  const measuredImpact = candidateStronger && draft.measuredImpact.trim()
    ? draft.measuredImpact
    : existing.measuredImpact.trim() || draft.measuredImpact;
  const title = existing.title ?? draft.title;
  return Object.freeze({
    ...existing, ...(title ? { title } : {}), severity,
    proofBasis: candidateStronger ? draft.proofBasis : existing.proofBasis, measuredImpact,
    evidenceRefs: Object.freeze([...new Set([...existing.evidenceRefs, ...draft.evidenceRefs])]),
    evidenceVersion: existing.evidenceVersion + 1,
  });
}

function mergeFinding(
  state: OrchestrationState,
  draft: FindingDraft,
  childId: string,
): { readonly record: FindingRecord; readonly status: "new" | "merged" | "upgraded"; readonly stale: boolean } {
  const fingerprint = findingFingerprint(draft);
  const existing = state.findings.find((finding) => finding.fingerprint === fingerprint);
  if (!existing) return { record: newFindingRecord(fingerprint, draft, childId, nextFindingNumber(state.findings)), status: "new", stale: false };
  if (compareProofStrength(existing, draft).verdict === "DUP") return { record: existing, status: "merged", stale: false };
  const upgraded = upgradedFindingRecord(existing, draft);
  const stale = existing.reportEvidenceVersion !== undefined && existing.reportEvidenceVersion < upgraded.evidenceVersion;
  return { record: upgraded, status: "upgraded", stale };
}

function applyFindingDrafts(
  store: OrchestrationStore,
  baseState: OrchestrationState,
  drafts: readonly FindingDraft[],
  childId: string,
  noteWrite: NoteWrite,
): { findings: FindingRecord[]; assigned: MergeReceipt["assigned"]; staleReports: string[] } {
  const findings = [...baseState.findings];
  const assigned: { id: string; fingerprint: string; status: "new" | "merged" | "upgraded" }[] = [];
  const staleReports: string[] = [];
  for (const draft of drafts) {
    const merged = mergeFinding({ ...baseState, findings }, draft, childId);
    const index = findings.findIndex((finding) => finding.fingerprint === merged.record.fingerprint);
    if (index >= 0) findings[index] = merged.record;
    else findings.push(merged.record);
    assigned.push({ id: merged.record.id, fingerprint: merged.record.fingerprint, status: merged.status });
    if (merged.status === "new" || merged.status === "upgraded") {
      const path = join(store.targetDir, "findings", `${merged.record.id}-${slug(merged.record.title ?? merged.record.vulnClass)}.md`);
      writeAtomicText(path, findingMarkdown(merged.record, draft));
      noteWrite(path);
    }
    if (merged.stale && merged.record.submissionDir) staleReports.push(merged.record.submissionDir);
  }
  return { findings, assigned, staleReports };
}

function rebuildSurfacesIndex(store: OrchestrationStore, noteWrite: NoteWrite): number {
  const surfacesDir = join(store.targetDir, "surfaces");
  ensurePrivateDir(surfacesDir);
  const files = readdirSync(surfacesDir).filter((name) => /^S-.*\.md$/i.test(name)).sort();
  const lines = ["# Surfaces index", "", ...files.map((name) => `- [${name.replace(/\.md$/i, "")}](${name})`), ""];
  writeAtomicText(join(surfacesDir, "index.md"), lines.join("\n"));
  noteWrite(join(surfacesDir, "index.md"));
  return files.length;
}

function appendUnique<T>(
  existing: readonly T[],
  incoming: readonly T[] | undefined,
  keyOf: (item: T) => string,
  path: string,
  noteWrite: NoteWrite,
): readonly T[] {
  if (!incoming?.length) return existing;
  const seen = new Set(existing.map(keyOf));
  const added: T[] = [];
  for (const item of incoming) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(item);
    appendJsonlLine(path, item);
    noteWrite(path);
  }
  if (!added.length) return existing;
  return Object.freeze([...existing, ...added]);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function severityOf(value: unknown): FindingSeverity | undefined {
  if (value === "INFO" || value === "LOW" || value === "MEDIUM" || value === "HIGH" || value === "CRITICAL") return value;
  return undefined;
}

function proofBasisOf(value: unknown): ProofBasis | undefined {
  if (value === "executed-live" || value === "executed-lab" || value === "static-analysis-unexecuted") return value;
  return undefined;
}

function draftIdentity(value: Record<string, unknown>): { vulnClass: string; host: string; method: string; routeTemplate: string } | undefined {
  if (!nonEmptyString(value.vulnClass) || !nonEmptyString(value.host) || !nonEmptyString(value.method) || !nonEmptyString(value.routeTemplate)) return undefined;
  return { vulnClass: value.vulnClass, host: value.host, method: value.method, routeTemplate: value.routeTemplate };
}

const optionalDraftText = (value: unknown): string => (typeof value === "string" ? value : "");

function draftEvidenceRefs(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(value.filter((ref): ref is string => typeof ref === "string").slice(0, 64));
}

function draftTitle(value: unknown): { title?: string } {
  return typeof value === "string" && value.trim() ? { title: value } : {};
}

function normalizeDraft(value: unknown): FindingDraft | undefined {
  if (!isRecord(value)) return undefined;
  const identity = draftIdentity(value);
  const severity = severityOf(value.severity);
  const proofBasis = proofBasisOf(value.proofBasis);
  if (!identity || !severity || !proofBasis) return undefined;
  return {
    ...identity, param: optionalDraftText(value.param), principal: optionalDraftText(value.principal),
    severity, proofBasis, measuredImpact: optionalDraftText(value.measuredImpact),
    evidenceRefs: draftEvidenceRefs(value.evidenceRefs), ...draftTitle(value.title),
  };
}

function readShardFindings(store: OrchestrationStore, childId: string): FindingDraft[] {
  const dir = join(store.runDir(childId), "findings-draft");
  if (!existsSync(dir)) return [];
  const drafts: FindingDraft[] = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".json")).sort().slice(0, MAX_SHARD_DRAFTS)) {
    const text = readSafeFile(join(dir, name), 512 * 1024);
    if (text === undefined) continue;
    try {
      const parsed = normalizeDraft(JSON.parse(text) as unknown);
      if (parsed) drafts.push(parsed);
    } catch {
    }
  }
  return drafts;
}

function readShardEvidence(store: OrchestrationStore, childId: string): EvidenceBlob[] {
  const dir = join(store.runDir(childId), "evidence");
  const blobs: EvidenceBlob[] = [];
  if (!existsSync(dir)) return blobs;
  let totalBytes = 0;
  for (const name of readdirSync(dir).sort().slice(0, MAX_SHARD_FILES)) {
    const path = join(dir, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > MAX_SINGLE_BLOB_BYTES || totalBytes + stat.size > MAX_TOTAL_BLOB_BYTES) continue;
      blobs.push({ name, content: readFileSync(path) });
      totalBytes += stat.size;
    } catch {
    }
  }
  return blobs;
}

export function mergeShard(input: MergeInput): MergeReceipt {
  const { store, childId, attempt } = input;
  const noteWrite = input.noteWrite ?? (() => undefined);
  const state = store.loadState() ?? defaultState(store, input.sessionId);
  const drafts = [...(input.findings ?? []), ...readShardFindings(store, childId)];
  const mergedFindings = applyFindingDrafts(store, state, drafts, childId, noteWrite);
  const evidenceIndexed = indexEvidence(store, [...(input.evidence ?? []), ...readShardEvidence(store, childId)], noteWrite);
  const deadEnds = appendUnique(state.deadEnds, input.deadEnds, (entry) => entry.id, join(store.targetDir, "dead-ends.jsonl"), noteWrite);
  const capabilities = appendUnique(state.capabilities, input.capabilities, (entry) => entry.id, join(store.targetDir, "capabilities.jsonl"), noteWrite);
  const frontier = appendUnique(state.frontier, input.frontier, (entry) => entry.key, join(store.targetDir, "frontier.jsonl"), noteWrite);
  const surfacesIndexed = input.rebuildSurfaces ? rebuildSurfacesIndex(store, noteWrite) : 0;
  store.saveState({
    ...state, findings: Object.freeze(mergedFindings.findings), capabilities, deadEnds, frontier, updatedAt: Date.now(),
  });
  noteWrite(store.statePath);
  store.appendEvent({ kind: "shard_merged", childId, attempt, assigned: mergedFindings.assigned.length, evidenceIndexed, staleReports: mergedFindings.staleReports.length });
  noteWrite(store.eventsPath);
  return { childId, assigned: mergedFindings.assigned, evidenceIndexed, staleReports: Object.freeze(mergedFindings.staleReports), surfacesIndexed };
}
