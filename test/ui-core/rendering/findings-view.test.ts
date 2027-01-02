import { expect, it } from "vitest";
import type { FindingRecord } from "../../../src/agent/subagents/hacker-types.js";
import { parseFinding } from "../../../src/store/finding-record.js";
import { findingsDetail, findingsDisplayTitle, findingsPane, findingsPanelTitle, findingsStatusChip, findingsWorkType } from "../../../src/ui-core/rendering/findings-view.js";
import { planPagerContent } from "../../../src/ui-core/rendering/plan-view.js";
import { findingsKey, scrollFindings, toggleFinding, visibleFindings } from "../../../src/classic/panels/findings-panel.js";
import { PLAN_INITIAL_STATE } from "../../../src/classic/panels/plan-panel.js";

const record: FindingRecord = {
  id: "r1", title: "Sample", fingerprint: "sample", vulnClass: "sample", host: "example.test", method: "GET",
  routeTemplate: "/", param: "", principal: "", severity: "HIGH", proofBasis: "executed-lab", measuredImpact: "Recorded",
  evidenceRefs: ["reference"], evidenceVersion: 1, validationVerdict: "PASS", sourceChildId: "owner",
};
const entry = parseFinding("f1", { title: "Sample", category: "needs_work", evidence: "different observation" });
const board = { sessionId: "test", revision: 1, entries: [entry] };

it("keeps reviewed evidence distinct without fabricating scores or promoting unverified entries", () => {
  const pane = findingsPane(board, [
    record, record, { ...record, id: "r2", evidenceRefs: [entry.evidence] },
    { ...record, id: "r3", title: "Still open", proofBasis: "static-analysis-unexecuted" },
    { ...record, id: "r4", title: "Negative", validationVerdict: "REJECTED" },
    { ...record, id: "r5", title: "Missing proof", evidenceRefs: [] },
  ]);
  expect(pane.tasks).toHaveLength(5);
  expect(pane.tasks[0]).toMatchObject({ title: "Worker r1 Sample [HIGH]", sectionId: "category-ready", note: expect.stringContaining("Verdict: PASS") });
  expect(pane.rows.filter(row => row.heading).map(row => row.title)).toEqual([
    "Ready for submission (1)", "Needs more work (3)", "No verified impact (1)",
  ]);
  expect(findingsDetail(pane)).toContain("### Worker r4 Negative [HIGH]");
  expect(board.entries).toEqual([entry]);
});

it("keeps selection by id after reordering and scrolls a narrow pane without wrapping at the ends", () => {
  const entries = Array.from({ length: 30 }, (_, i) => ({ ...entry, title: `Item ${i}`, id: `f${i + 1}` }));
  const pane = findingsPane({ ...board, entries });
  const first = toggleFinding(pane, PLAN_INITIAL_STATE, 1);
  const reordered = findingsPane({ ...board, entries: [...entries].reverse() });
  expect(visibleFindings(reordered, first, 20, 10).some(row => row.selected && row.text.includes("Item 0"))).toBe(true);
  const end = scrollFindings(pane, first, 20, 4, 200);
  expect(visibleFindings(pane, end, 20, 4).at(-1)?.text).toContain("Item 29");
  expect(scrollFindings(pane, end, 20, 4, 3)).toBe(end);
  const start = scrollFindings(pane, end, 20, 4, -200);
  const collapsed = findingsKey(pane, start, "left").state;
  expect(visibleFindings(pane, collapsed, 40, 10)).toHaveLength(1);
  const other = findingsPane({ ...board, sessionId: "other" });
  expect(visibleFindings(other, collapsed, 40, 10)).toHaveLength(2);
});

it("derives findings titles, work types, status chips and pager headers from session and engagement metadata", () => {
  const ready = parseFinding("f1", { title: "XSS", cvss: 6.1, impact: "Session read", evidence: "poc", impactLevel: "moderate", trivial: false });
  const open = parseFinding("f2", { title: "Open redirect", category: "needs_work", evidence: "pending" });
  const logged = parseFinding("f3", { title: "Version header", category: "no_impact", evidence: "info" });
  const bounty = findingsPane({ sessionId: "s1", revision: 1, entries: [ready] }, [], "bug_bounty");
  expect(findingsWorkType(bounty)).toBe("bug bounty");
  expect(findingsStatusChip(bounty)).toEqual({ label: "READY", tone: "ready" });
  expect(findingsDisplayTitle(bounty)).toBe("Bug bounty findings");
  expect(findingsPanelTitle(bounty, { sessionId: "s1", title: "Acme API audit" })).toBe("Findings · Acme API audit");
  expect(findingsDisplayTitle(bounty, { sessionId: "other", title: "Wrong session" })).toBe("Bug bounty findings");
  expect(findingsDisplayTitle(bounty, { sessionId: "s1", title: "Findings" })).toBe("Bug bounty findings");
  expect(planPagerContent(bounty, { sessionId: "s1", title: "Acme API audit" })).toMatchObject({
    title: "Findings · Acme API audit",
    body: expect.stringContaining("# Acme API audit\n\nType: bug bounty · Recorded: 1"),
  });
  const solo = findingsPane({ sessionId: "s1", revision: 1, entries: [open] });
  expect(findingsWorkType(solo)).toBe("assessment");
  expect(findingsStatusChip(solo)).toEqual({ label: "OPEN", tone: "open" });
  expect(findingsPanelTitle(solo)).toBe("Findings");
  expect(findingsStatusChip(findingsPane({ sessionId: "s1", revision: 1, entries: [logged] }))).toEqual({ label: "LOGGED", tone: "logged" });
  expect(findingsDetail(findingsPane({ sessionId: "s1", revision: 1, entries: [] }))).toBe("No findings yet");
});

it("labels session rows once on every surface and distinguishes canonical worker records", () => {
  const saved = [
    parseFinding("f100", { title: "F100 — Timeout", category: "needs_work", evidence: "log" }),
    parseFinding("f1", { title: "F5 controller", category: "needs_work", evidence: "notes" }),
  ];
  const pane = findingsPane({ ...board, entries: saved }, [{ ...record, id: "F-01", title: "F-01: Sample" }]);
  expect(pane.tasks.map(row => row.title)).toEqual(["Worker F-01 Sample [HIGH]", "F100 Timeout", "F01 F5 controller"]);
  expect(findingsDetail(pane)).toContain("### F100 Timeout");
  expect(findingsDetail(pane)).not.toContain("2. F100");
  expect(pane.tasks.map(row => row.id)).toEqual(["reviewed-owner-F-01", "f100", "f1"]);
});
