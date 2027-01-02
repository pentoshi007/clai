import type { EngagementType, FindingRecord } from "../../agent/subagents/hacker-types.js";
import { shortenPlanGoal, type PlanTask } from "../../store/plan.js";
import { sanitizeSubagentText } from "../../store/subagents.js";
import { sanitizeDisplayText } from "./sanitize-display.js";
import {
  categoryLabels, findingCategories, findingDetails, findingNumber, findingPriority, findingTitle, withoutNumberPrefix,
  type FindingCategory, type Findings, type RankedFinding,
} from "../../store/finding-record.js";

const WORK_TYPE_LABELS: Record<EngagementType, string> = {
  bug_bounty: "bug bounty",
  pentest: "pentest",
  vapt: "vapt",
  ctf: "ctf",
  red_team: "red team",
};

const WORK_TITLE_LABELS: Record<EngagementType, string> = {
  bug_bounty: "Bug bounty findings",
  pentest: "Pentest findings",
  vapt: "VAPT findings",
  ctf: "CTF findings",
  red_team: "Red team findings",
};

interface SessionHeading {
  readonly sessionId: string;
  readonly title?: string | undefined;
}

export interface FindingStatusChip {
  readonly label: "READY" | "OPEN" | "LOGGED";
  readonly tone: "ready" | "open" | "logged";
}

export interface FindingRow extends PlanTask {
  readonly sectionId: string;
  readonly heading: boolean;
}

export interface FindingsPane {
  readonly findings: true;
  readonly sessionId: string;
  readonly workType?: EngagementType | undefined;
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

function reviewedTitle(record: FindingRecord, id: string): string {
  const title = clean(record.title, 200) || [clean(record.vulnClass, 100), clean(record.host, 100), clean(record.routeTemplate, 160)].filter(Boolean).join(" · ");
  const canonical = /^F-(\d+)$/i.exec(id);
  return canonical ? withoutNumberPrefix(title, Number(canonical[1])) : title;
}

function reviewedEntry(record: FindingRecord): RankedFinding | undefined {
  const id = clean(record.id, 128);
  const title = reviewedTitle(record, id);
  if (!id || !title) return;
  const impact = clean(record.measuredImpact, 2000);
  const refs = Array.isArray(record.evidenceRefs) ? record.evidenceRefs.map(ref => clean(ref, 500)).filter(Boolean) : [];
  const evidence = refs.join(", ").slice(0, 2000);
  const verdict = clean(record.validationVerdict, 40) || "awaiting review";
  return {
    id: `reviewed-${clean(record.sourceChildId, 128)}-${id}`, title, label: `Worker ${id}`,
    category: reviewedCategory(record, impact, evidence),
    description: `Verdict: ${verdict}`,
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

export function findingsPane(board: Findings, reviewed: readonly FindingRecord[] = [], workType?: EngagementType): FindingsPane {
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
      const row: FindingRow = {
        id: entry.id, title: `${entry.label ?? findingNumber(entry.id)} ${title}`, sectionId, heading: false, state: "pending",
        note: findingDetails(entry),
      };
      tasks.push(row);
      rows.push(row);
    }
  }
  return { findings: true, sessionId: board.sessionId, ...(workType ? { workType } : {}), rows, tasks, emptyText: "No findings yet" };
}

export function findingsWorkType(pane: FindingsPane): string {
  return pane.workType ? WORK_TYPE_LABELS[pane.workType] : "assessment";
}

export function findingsStatusChip(pane: FindingsPane): FindingStatusChip {
  if (pane.tasks.some(row => row.sectionId === "category-ready")) return { label: "READY", tone: "ready" };
  if (pane.tasks.some(row => row.sectionId === "category-needs_work")) return { label: "OPEN", tone: "open" };
  return { label: "LOGGED", tone: "logged" };
}

export function findingsDisplayTitle(pane: FindingsPane, session?: SessionHeading): string {
  if (session?.sessionId === pane.sessionId && session.title) {
    const title = sanitizeDisplayText(session.title).trim();
    if (title && !/^findings?$/i.test(title)) return shortenPlanGoal(title);
  }
  return pane.workType ? WORK_TITLE_LABELS[pane.workType] : "Findings";
}

export function findingsPanelTitle(pane: FindingsPane, session?: SessionHeading): string {
  const heading = findingsDisplayTitle(pane, session);
  return heading === "Findings" ? "Findings" : `Findings · ${heading}`;
}

export function isFindingHeading(task: PlanTask): boolean {
  return "heading" in task && task.heading === true;
}

export function visibleFindingItems(pane: FindingsPane, collapsed?: ReadonlySet<string>): readonly FindingRow[] {
  if (!collapsed?.size) return pane.rows;
  return pane.rows.filter(row => row.heading || !collapsed.has(row.sectionId));
}

export function findingsDetail(pane: FindingsPane, session?: SessionHeading): string {
  if (!pane.rows.length) return pane.emptyText;
  const rows = pane.rows.map(row => row.heading ? `## ${row.title}` : `### ${row.title}\n\n${row.note}`);
  return [`# ${findingsDisplayTitle(pane, session)}`, `Type: ${findingsWorkType(pane)} · Recorded: ${pane.tasks.length}`, ...rows].join("\n\n");
}
