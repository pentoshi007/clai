import { redactSecrets } from "../llm/provider.js";
import { sanitizeDisplayText } from "../ui-core/rendering/sanitize-display.js";

export const impactLevels = ["limited", "moderate", "major", "severe"] as const;
export type ImpactLevel = (typeof impactLevels)[number];
export const findingCategories = ["ready", "needs_work", "no_impact"] as const;
export type FindingCategory = (typeof findingCategories)[number];
export const categoryLabels: Record<FindingCategory, string> = {
  ready: "Ready for submission",
  needs_work: "Needs more work",
  no_impact: "No verified impact",
};
export const duplicateRisks = ["low", "medium", "high"] as const;
type DuplicateRisk = (typeof duplicateRisks)[number];

export interface Finding {
  readonly id: string;
  readonly title: string;
  readonly category: FindingCategory;
  readonly cvss: number | null;
  readonly description: string;
  readonly evidence: string;
  readonly impact: string | null;
  readonly impactLevel: ImpactLevel | null;
  readonly payout: number | null;
  readonly trivial: boolean | null;
  readonly easyToFind: boolean | null;
  readonly duplicateRisk: DuplicateRisk | null;
}

export interface Findings {
  readonly sessionId: string;
  readonly revision: number;
  readonly entries: readonly Finding[];
}

export function severity(score: number): string {
  if (score >= 9) return "CRITICAL";
  if (score >= 7) return "HIGH";
  if (score >= 4) return "MEDIUM";
  return score > 0 ? "LOW" : "INFO";
}

const NUMBER_PREFIX = /^[[(]?F-?0*(\d+)\b[\])]?\s*[:.–—-]?\s*/i;

export function findingNumber(id: string): string {
  return `F${id.slice(1).padStart(2, "0")}`;
}

export function sessionFindingId(value: unknown): string | undefined {
  const number = typeof value === "string" ? /^f0*(\d+)$/i.exec(value.trim()) : null;
  return number ? `f${Number(number[1])}` : undefined;
}

export function withoutNumberPrefix(title: string, number: number): string {
  const prefix = NUMBER_PREFIX.exec(title);
  if (!prefix || Number(prefix[1]) !== number) return title;
  return title.slice(prefix[0].length) || title;
}

export function findingTitle(entry: Finding): string {
  return entry.cvss === null ? entry.title : `${entry.title} [${severity(entry.cvss)} ${entry.cvss.toFixed(1)}]`;
}

export function findingDetails(entry: Finding): string {
  return [
    entry.description,
    entry.impact && `Impact${entry.impactLevel ? ` (${entry.impactLevel})` : ""}: ${entry.impact}`,
    `Evidence: ${entry.evidence}`,
    `Payout: ${entry.payout ?? "unverified / N/A"}`,
    entry.trivial !== null && `Trivial: ${entry.trivial ? "yes" : "no"}`,
    entry.easyToFind !== null && `Easy to find: ${entry.easyToFind ? "yes" : "no"}`,
    entry.duplicateRisk && `Duplicate risk: ${entry.duplicateRisk}`,
  ].filter(Boolean).join("\n");
}

function text(value: unknown, field: string, limit: number): string {
  if (typeof value !== "string") throw new Error(`Missing ${field}.`);
  const clean = redactSecrets(sanitizeDisplayText(value)).trim();
  if (!clean && field !== "description") throw new Error(`Missing ${field}.`);
  if (clean.length > limit) throw new Error(`${field} exceeds ${limit} characters.`);
  return clean;
}

function score(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value * 10) || value < 0 || value > 10) {
    throw new Error("CVSS must be 0–10 with at most one decimal place.");
  }
  return value;
}

function payout(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("Invalid payout.");
  return value;
}

function choice<T extends string>(value: unknown, choices: readonly T[], name: string): T {
  const selected = choices.find(candidate => candidate === value);
  if (!selected) throw new Error(`${name} must be ${choices.join(", ")}.`);
  return selected;
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean.`);
  return value;
}

function parseOptional<T>(value: unknown, required: boolean, parse: (value: unknown) => T): T | null {
  return !required && value == null ? null : parse(value);
}

export function parseFinding(id: string, fields: Record<string, unknown>): Finding {
  const category = fields.category === undefined ? "ready" : choice(fields.category, findingCategories, "category");
  const ready = category === "ready";
  return {
    id, category,
    title: withoutNumberPrefix(text(fields.title, "title", 200).replace(/\s+/g, " "), Number(id.slice(1))),
    cvss: parseOptional(fields.cvss, ready, score),
    description: text(fields.description ?? "", "description", 4000),
    evidence: text(fields.evidence, "evidence", 2000),
    impact: parseOptional(fields.impact, ready, value => text(value, "impact", 2000)),
    impactLevel: parseOptional(fields.impactLevel, ready, value => choice(value, impactLevels, "impactLevel")),
    payout: payout(fields.payout),
    trivial: parseOptional(fields.trivial, ready, value => flag(value, "trivial")),
    easyToFind: parseOptional(fields.easyToFind, false, value => flag(value, "easyToFind")),
    duplicateRisk: parseOptional(fields.duplicateRisk, false, value => choice(value, duplicateRisks, "duplicateRisk")),
  };
}

function downgrade(entry: Finding): number {
  return Number(entry.trivial === true) + Number(entry.easyToFind === true)
    + Number(entry.duplicateRisk === "high") + Number(entry.payout === 0);
}

function impactRank(entry: Finding): number {
  return entry.impactLevel ? impactLevels.indexOf(entry.impactLevel) : -1;
}

export type RankedFinding = Finding & { readonly reportedSeverity?: string; readonly label?: string };

function severityRank(entry: RankedFinding): number {
  const band = entry.cvss === null ? entry.reportedSeverity : severity(entry.cvss);
  return band ? ["INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL"].indexOf(band) : -1;
}

export function findingPriority(a: RankedFinding, b: RankedFinding): number {
  const left = a.cvss ?? -1;
  const right = b.cvss ?? -1;
  const tier = severityRank(b) - severityRank(a);
  return findingCategories.indexOf(a.category) - findingCategories.indexOf(b.category)
    || downgrade(a) - downgrade(b) || tier || impactRank(b) - impactRank(a)
    || (b.payout ?? 0) - (a.payout ?? 0)
    || duplicateRisks.indexOf(a.duplicateRisk ?? "medium") - duplicateRisks.indexOf(b.duplicateRisk ?? "medium")
    || right - left;
}

function insertAt(entries: Finding[], entry: Finding, position: unknown): void {
  if (position === undefined) {
    const index = entries.findIndex(other => findingPriority(entry, other) < 0);
    entries.splice(index < 0 ? entries.length : index, 0, entry);
    return;
  }
  if (typeof position !== "number" || !Number.isInteger(position) || position < 1 || position > entries.length + 1) {
    throw new Error(`Position must be 1–${entries.length + 1}.`);
  }
  const group = findingCategories.indexOf(entry.category);
  const start = entries.filter(other => findingCategories.indexOf(other.category) < group).length;
  const end = start + entries.filter(other => other.category === entry.category).length;
  if (position <= start || position > end + 1) throw new Error(`Position must stay within ${entry.category}: ${start + 1}–${end + 1}.`);
  entries.splice(position - 1, 0, entry);
}

function checkDuplicate(entries: readonly Finding[], entry: Finding): void {
  const title = entry.title.toLowerCase();
  const existing = entries.find(other => other.title.toLowerCase() === title);
  if (existing) throw new Error(`Title already recorded as ${findingNumber(existing.id)}. Update it instead.`);
}

const fields = ["title", "category", "cvss", "impact", "impactLevel", "description", "evidence", "payout", "trivial", "easyToFind", "duplicateRisk"];

function validateEdit(action: string, args: Record<string, unknown>): void {
  const allowed = action === "findings.add" ? ["position"] : ["id", "position"];
  if (action === "findings.move") {
    if (args.position === undefined) throw new Error("Provide a position.");
  } else {
    if (!["findings.add", "findings.update"].includes(action)) throw new Error("Unknown findings action.");
    if (!fields.some(field => Object.hasOwn(args, field))) throw new Error("Provide finding fields.");
    allowed.push(...fields);
  }
  if (args.position === null) throw new Error("Invalid position.");
  const unexpected = Object.keys(args).find(key => !allowed.includes(key));
  if (unexpected !== undefined) throw new Error(`Unexpected field: ${unexpected}.`);
}

export function editFindings(current: Findings, action: string, args: Record<string, unknown>): Findings {
  validateEdit(action, args);
  const entries = [...current.entries];
  const add = action === "findings.add";
  const target = sessionFindingId(args.id);
  const index = entries.findIndex(entry => entry.id === target);
  const prior = entries[index];
  if (!add && !prior) throw new Error("Unknown finding id. Check findings.list.");
  const id = prior?.id ?? `f${entries.length + 1}`;
  const entry = parseFinding(id, { ...prior, ...args });
  if (prior) entries.splice(index, 1);
  checkDuplicate(entries, entry);
  const keepPosition = prior && findingPriority(entry, prior) === 0;
  insertAt(entries, entry, args.position ?? (keepPosition ? index + 1 : undefined));
  return { sessionId: current.sessionId, revision: current.revision + 1, entries };
}
