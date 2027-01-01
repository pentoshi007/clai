import type { FindingRecord } from "../../agent/subagents/hacker-types.js";
import type { PlanTask } from "../../store/plan.js";
import { sanitizeSubagentText } from "../../store/subagents.js";
import {
  categoryLabels, findingCategories, findingDetails, findingPriority, findingTitle,
  type FindingCategory, type Findings, type RankedFinding,
} from "../../store/finding-record.js";

export interface FindingRow extends PlanTask {
  readonly sectionId: string;
  readonly heading: boolean;
}

export interface FindingsPane {
  readonly findings: true;
  readonly sessionId: string;
  readonly tasks: FindingRow[];
  readonly rows: FindingRow[];
  readonly emptyText: string;
}

function clean(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  return sanitizeSubagentText(value).trim().replace(/\s+/g, " ").slice(0, limit);
}

function reviewedCategory(record: FindingRecord, impact: string, evidence: string): FindingCategory {
  if (record.validationVerdict === "REJECTED") return "no_impact";
  if (record.validationVerdict !== "PASS" || !evidence || !impact) return "needs_work";
  return record.proofBasis === "executed-live" || record.proofBasis === "executed-lab" ? "ready" : "needs_work";
}

function reviewedEntry(record: FindingRecord): RankedFinding | undefined {
  const id = clean(record.id, 128);
  const title = clean(record.title, 200) || [clean(record.vulnClass, 100), clean(record.host, 100), clean(record.routeTemplate, 160)].filter(Boolean).join(" · ");
  if (!id || !title) return;
  const impact = clean(record.measuredImpact, 2000);
  const refs = Array.isArray(record.evidenceRefs) ? record.evidenceRefs.map(ref => clean(ref, 500)).filter(Boolean) : [];
  const evidence = refs.join(", ").slice(0, 2000);
  const verdict = clean(record.validationVerdict, 40) || "awaiting review";
  return {
    id: `reviewed-${clean(record.sourceChildId, 128)}-${id}`, title,
    category: reviewedCategory(record, impact, evidence),
    description: `Worker record ${id} · ${verdict}`,
    reportedSeverity: clean(record.severity, 12), cvss: null,
    impact: impact || null, impactLevel: null, evidence: evidence || "No reference recorded",
    payout: null, trivial: null, easyToFind: null, duplicateRisk: record.validationVerdict === "MERGED" ? "high" : null,
  };
}

function paneEntries(board: Findings, reviewed: readonly FindingRecord[]): readonly RankedFinding[] {
  if (!reviewed.length) return board.entries;
  const entries: RankedFinding[] = [...board.entries];
  const saved = new Map(entries.map(entry => [entry.title.toLowerCase(), entry.evidence]));
  const seen = new Set<string>();
  for (const record of reviewed) {
    const entry = reviewedEntry(record);
    if (!entry || seen.has(entry.id) || saved.get(entry.title.toLowerCase()) === entry.evidence) continue;
    seen.add(entry.id);
    const index = entries.findIndex(other => findingPriority(entry, other) < 0);
    entries.splice(index < 0 ? entries.length : index, 0, entry);
  }
  return entries;
}

export function findingsPane(board: Findings, reviewed: readonly FindingRecord[] = []): FindingsPane {
  const entries = paneEntries(board, reviewed);
  const rows: FindingRow[] = [];
  const tasks: FindingRow[] = [];
  for (const category of findingCategories) {
    const group = entries.filter(entry => entry.category === category);
    if (!group.length) continue;
    const sectionId = `category-${category}`;
    rows.push({ id: sectionId, sectionId, heading: true, title: `${categoryLabels[category]} (${group.length})`, state: "pending" });
    for (const entry of group) {
      const title = entry.reportedSeverity ? `${entry.title} [${entry.reportedSeverity}]` : findingTitle(entry);
      const row: FindingRow = { id: entry.id, title, sectionId, heading: false, state: "pending", note: findingDetails(entry) };
      tasks.push(row);
      rows.push(row);
    }
  }
  return { findings: true, sessionId: board.sessionId, rows, tasks, emptyText: "No findings yet" };
}

export function isFindingHeading(task: PlanTask): boolean {
  return "heading" in task && task.heading === true;
}

export function visibleFindingItems(pane: FindingsPane, collapsed?: ReadonlySet<string>): readonly FindingRow[] {
  if (!collapsed?.size) return pane.rows;
  return pane.rows.filter(row => row.heading || !collapsed.has(row.sectionId));
}

export function findingsDetail(pane: FindingsPane): string {
  let index = 0;
  const rows = pane.rows.map(row => row.heading ? `## ${row.title}` : `### ${++index}. ${row.title}\n\n${row.note}`);
  return rows.join("\n\n") || pane.emptyText;
}
