import { redactSecrets } from "../llm/provider.js";
import { sanitizeDisplayText } from "../ui-core/rendering/sanitize-display.js";

export const impactLevels = ["limited", "moderate", "major", "severe"] as const;
export type ImpactLevel = (typeof impactLevels)[number];

export interface Finding {
  readonly id: string;
  readonly title: string;
  readonly cvss: number;
  readonly description: string;
  readonly evidence: string;
  readonly impact: string;
  readonly impactLevel: ImpactLevel;
  readonly payout: number | null;
  readonly trivial: boolean;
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

export function findingTitle(entry: Finding): string {
  return `${entry.title} [${severity(entry.cvss)} ${entry.cvss.toFixed(1)}]`;
}

export function findingDetails(entry: Finding): string {
  return [
    entry.description,
    `Impact (${entry.impactLevel}): ${entry.impact}`,
    `Evidence: ${entry.evidence}`,
    `Payout: ${entry.payout ?? "unverified / N/A"} · Trivial: ${entry.trivial ? "yes" : "no"}`,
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

export function parseFinding(id: string, fields: Record<string, unknown>): Finding {
  const impactLevel = impactLevels.find(level => level === fields.impactLevel);
  if (!impactLevel) throw new Error(`impactLevel must be ${impactLevels.join(", ")}.`);
  if (typeof fields.trivial !== "boolean") throw new Error("trivial must be a boolean.");
  return {
    id,
    title: text(fields.title, "title", 200).replace(/\s+/g, " "),
    cvss: score(fields.cvss),
    description: text(fields.description ?? "", "description", 4000),
    evidence: text(fields.evidence, "evidence", 2000),
    impact: text(fields.impact, "impact", 2000),
    impactLevel,
    payout: payout(fields.payout),
    trivial: fields.trivial,
  };
}

function priority(a: Finding, b: Finding): number {
  const tier = severity(a.cvss) === severity(b.cvss) ? 0 : b.cvss - a.cvss;
  return tier || impactLevels.indexOf(b.impactLevel) - impactLevels.indexOf(a.impactLevel)
    || (b.payout ?? 0) - (a.payout ?? 0) || Number(a.trivial) - Number(b.trivial) || b.cvss - a.cvss;
}

function insertAt(entries: Finding[], entry: Finding, position: unknown): void {
  if (position === undefined) {
    const index = entries.findIndex(other => priority(entry, other) < 0);
    entries.splice(index < 0 ? entries.length : index, 0, entry);
    return;
  }
  if (typeof position !== "number" || !Number.isInteger(position) || position < 1 || position > entries.length + 1) {
    throw new Error(`Position must be 1–${entries.length + 1}.`);
  }
  entries.splice(position - 1, 0, entry);
}

function checkDuplicate(entries: readonly Finding[], entry: Finding): void {
  const title = entry.title.toLowerCase();
  const existing = entries.find(other => other.title.toLowerCase() === title);
  if (existing) throw new Error(`Title already recorded as ${existing.id}. Update it instead.`);
}

const fields = ["title", "cvss", "impact", "impactLevel", "description", "evidence", "payout", "trivial"];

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
  const index = entries.findIndex(entry => entry.id === args.id);
  const prior = entries[index];
  if (!add && !prior) throw new Error("Unknown finding id. Check findings.list.");
  const id = prior?.id ?? `f${entries.length + 1}`;
  const entry = parseFinding(id, { ...prior, ...args });
  if (prior) entries.splice(index, 1);
  checkDuplicate(entries, entry);
  const keepPosition = prior && priority(entry, prior) === 0;
  insertAt(entries, entry, args.position ?? (keepPosition ? index + 1 : undefined));
  return { sessionId: current.sessionId, revision: current.revision + 1, entries };
}
