import { expect, it } from "vitest";
import type { FindingRecord } from "../../../src/agent/subagents/hacker-types.js";
import { parseFinding } from "../../../src/store/finding-record.js";
import { findingsDetail, findingsPane } from "../../../src/ui-core/rendering/findings-view.js";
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
  expect(pane.tasks[0]).toMatchObject({ title: "Sample [HIGH]", sectionId: "category-ready" });
  expect(pane.rows.filter(row => row.heading).map(row => row.title)).toEqual([
    "Ready for submission (1)", "Needs more work (3)", "No verified impact (1)",
  ]);
  expect(findingsDetail(pane)).toContain("### 5. Negative [HIGH]");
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
