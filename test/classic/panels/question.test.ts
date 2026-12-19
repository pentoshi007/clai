import { describe, expect, it } from "vitest";
import type { QuestionAnswer, QuestionRequest } from "../../../src/app/ports/question-port.js";
import { parseUserQuestions } from "../../../src/tools/user-ask.js";
import { panelFrameRows } from "../../../src/classic/panels/panel-frame.js";
import { questionRowsWanted, questionView } from "../../../src/classic/panels/question-panel.js";
import { questionFlowInitialState } from "../../../src/ui-core/question/question-flow.js";
import { createHarness, ink, rowsOf } from "./harness.js";

const request: QuestionRequest = {
  questions: [
    {
      question: "Which auth flow?",
      header: "Auth",
      options: [
        { label: "OAuth (Recommended)", description: "Reuses the identity provider" },
        { label: "Magic link", description: "No passwords" },
      ],
      multiSelect: false,
    },
    { question: "Ship docs?", options: [{ label: "Yes" }, { label: "No" }], multiSelect: false },
  ],
};

describe("question panel", () => {
  it("offers typing as choice 2 when the model supplies one option", async () => {
    const single = parseUserQuestions({ questions: [{ question: "Database?", options: [{ label: "SQLite" }] }] });
    if (typeof single === "string") throw new Error(single);
    const state = questionFlowInitialState(single);
    const frame = questionView({ ink, columns: 90, rows: 12, request: single, state });
    const rows = rowsOf(panelFrameRows(frame).rows).join("\n");
    expect(rows).toContain("1. SQLite");
    expect(rows).toContain("2. Type your own answer…");
    const harness = createHarness();
    const pending = harness.overlay.openQuestions(single);
    harness.press("2");
    harness.handlePasteThroughPanels("Postgres");
    harness.press("enter");
    await expect(pending).resolves.toEqual([{ selected: [], custom: "Postgres" }]);
  });

  it("renders the header, counter, options, and a typed-answer row", () => {
    const state = questionFlowInitialState(request);
    const frame = questionView({ ink, columns: 90, rows: 12, request, state });
    const rows = rowsOf(panelFrameRows(frame).rows);
    expect(frame.title).toBe("? Auth");
    expect(frame.counter).toBe("1/2");
    expect(rows.some((row) => row.includes("Which auth flow?"))).toBe(true);
    expect(rows.some((row) => row.includes("1. OAuth (Recommended)") && row.includes("Reuses the identity provider"))).toBe(true);
    expect(rows.some((row) => row.includes("3. Type your own answer…"))).toBe(true);
    expect(frame.hints).toContain("esc skip");
    expect(questionRowsWanted({ columns: 90, request, state })).toBe(7);
  });

  it.each([true, "secret"] as const)("opens a required %s editor, pastes and submits under its label", async (mode) => {
    const request: QuestionRequest = { questions: [{ question: "Source?", multiSelect: false,
      options: [{ label: "Supply value", requiresInput: mode }, { label: "Skip" }] }] };
    const harness = createHarness();
    const pending = harness.overlay.openQuestions(request);
    harness.press("enter");
    harness.press("enter");
    expect(harness.panels.getSnapshot().question.editing).toBe(true);
    harness.handlePasteThroughPanels("fixture123");
    const state = harness.panels.getSnapshot().question;
    const view = questionView({ ink, columns: 50, rows: 8, request, state });
    const rendered = rowsOf(panelFrameRows(view).rows).join("\n");
    expect(rendered).toContain("Supply value");
    expect(rendered).toContain(mode === "secret" ? "Save to /creds" : "Type or paste");
    expect(rendered.includes("fixture123")).toBe(mode !== "secret");
    harness.press("enter");
    await expect(pending).resolves.toEqual([{ selected: ["Supply value"], inputs: [{ label: "Supply value", value: "fixture123" }] }]);
    expect(JSON.stringify(harness.panels.getSnapshot().question)).not.toContain("fixture123");
  });

  it("wraps an option that does not fit and moves its description below it", () => {
    const state = questionFlowInitialState(request);
    const rows = rowsOf(panelFrameRows(questionView({ ink, columns: 50, rows: 12, request, state })).rows);
    expect(rows.filter((row) => row.includes("Reuses the identity provider"))).toHaveLength(1);
    expect(rows.some((row) => row.includes("1. OAuth (Recommended)") && row.includes("Reuses"))).toBe(false);
    expect(rows.some((row) => row.includes("2. Magic link — No passwords"))).toBe(true);
    expect(questionRowsWanted({ columns: 50, request, state })).toBe(8);
  });

  it("shows every word of long options instead of truncating them", () => {
    const label = "Keep sessions in Postgres with a nightly cleanup job and per-tenant retention windows";
    const long: QuestionRequest = {
      questions: [{ question: "Session storage?", options: [{ label, description: "Reuses the existing database cluster and backups" }, { label: "Redis" }], multiSelect: false }],
    };
    const state = questionFlowInitialState(long);
    const wanted = questionRowsWanted({ columns: 60, request: long, state });
    const rows = rowsOf(panelFrameRows(questionView({ ink, columns: 60, rows: wanted + 2, request: long, state })).rows);
    const text = rows.join(" ").replace(/[│╭╮╰╯─❯]/g, " ").replace(/\s+/g, " ");
    expect(text).toContain(label);
    expect(text).toContain("Reuses the existing database cluster and backups");
    expect(text.replace("Type your own answer…", "")).not.toContain("…");
  });

  it("answers through the panel controller and keeps escape inside the typed answer", async () => {
    const harness = createHarness();
    const pending = harness.overlay.openQuestions(request);
    expect(harness.press("2")).toBe(true);
    expect(harness.press("3")).toBe(true);
    expect(harness.handlePasteThroughPanels("later")).toBe(true);
    expect(harness.panels.handleEscape()).toBe(true);
    expect(harness.panels.getSnapshot().question.editing).toBe(false);
    expect(harness.panels.handleEscape()).toBe(false);
    expect(harness.press("3")).toBe(true);
    expect(harness.handlePasteThroughPanels("later")).toBe(true);
    expect(harness.press("enter")).toBe(true);
    const answers: QuestionAnswer[] = [{ selected: ["Magic link"] }, { selected: [], custom: "later" }];
    await expect(pending).resolves.toEqual(answers);
    expect(harness.overlay.getState().kind).toBe("none");
  });
});
