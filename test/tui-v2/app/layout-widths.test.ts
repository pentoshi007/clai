import { describe, expect, it } from "vitest";
import {
  appWidthBudget,
  focusAfterPlanSuppression,
} from "../../../src/tui-v2/app/layout-widths.js";
import { computeLayout, type PlanPlacement } from "../../../src/ui-core/layout/compute-layout.js";

const WIDTHS = [0, 1, 9, 19, 20, 23, 24, 27, 28, 55, 56, 59, 60, 100, 119, 120];
const PLACEMENTS: PlanPlacement[] = ["hidden", "overlay", "split"];

describe("OpenTUI App width budget", () => {
  it("keeps every child width inside the terminal and content parent", () => {
    for (const terminalWidth of WIDTHS) {
      for (const planPlacement of PLACEMENTS) {
        const budget = appWidthBudget({
          terminalWidth,
          planPresent: planPlacement !== "hidden",
          planPlacement,
          requestedSplitPlanWidth: 52,
        });

        expect(budget.terminalWidth).toBe(Math.max(0, terminalWidth));
        expect(
          budget.horizontalPadding * 2 + budget.contentInnerWidth,
        ).toBeLessThanOrEqual(budget.terminalWidth);
        expect(budget.chatContentWidth).toBeGreaterThanOrEqual(0);
        expect(budget.chatContentWidth).toBeLessThanOrEqual(
          budget.contentInnerWidth,
        );
        expect(budget.transcriptContentWidth).toBeGreaterThanOrEqual(0);
        expect(budget.transcriptContentWidth).toBeLessThanOrEqual(
          budget.chatContentWidth,
        );
        expect(
          budget.chatContentWidth +
            budget.splitPlanWidth +
            budget.overlayReserveWidth,
        ).toBeLessThanOrEqual(budget.contentInnerWidth);
        expect(budget.overlayPlanWidth).toBeLessThanOrEqual(
          budget.contentInnerWidth,
        );
      }
    }
  });

  it("suppresses an overlay that cannot coexist with usable chat", () => {
    const narrow = appWidthBudget({
      terminalWidth: 20,
      planPresent: true,
      planPlacement: "overlay",
      requestedSplitPlanWidth: 0,
    });
    expect(narrow.showPlanOverlay).toBe(false);
    expect(narrow.overlayPlanWidth).toBe(0);
    expect(narrow.chatContentWidth).toBe(20);

    const usable = appWidthBudget({
      terminalWidth: 64,
      planPresent: true,
      planPlacement: "overlay",
      requestedSplitPlanWidth: 0,
    });
    expect(usable).toMatchObject({
      showPlanOverlay: true,
      overlayPlanWidth: 32,
      chatContentWidth: 32,
      transcriptContentWidth: 32,
      planChatGap: 0,
    });
  });

  it.each([
    { terminalWidth: 120, planWidth: 37, transcriptWidth: 83 },
    { terminalWidth: 128, planWidth: 39, transcriptWidth: 89 },
    { terminalWidth: 160, planWidth: 47, transcriptWidth: 113 },
  ])("gives the transcript the trimmed pane column and the former gap at $terminalWidth columns", ({ terminalWidth, planWidth, transcriptWidth }) => {
    const layout = computeLayout({ columns: terminalWidth, rows: 40, planVisible: true, splitEnabled: true });
    const budget = appWidthBudget({
      terminalWidth,
      planPresent: true,
      planPlacement: layout.plan.placement,
      requestedSplitPlanWidth: layout.plan.width,
    });
    expect(budget.splitPlanWidth).toBe(planWidth);
    expect(budget.transcriptContentWidth).toBe(transcriptWidth);
    expect(budget.planChatGap).toBe(0);
    expect(budget.splitPlanWidth + budget.transcriptContentWidth).toBe(terminalWidth);
  });

  it("overlays chat when a manual pane fits but there is no room to reserve columns for it", () => {
    const budget = (terminalWidth: number) => appWidthBudget({
      terminalWidth, planPresent: true, planPlacement: "overlay", requestedSplitPlanWidth: 0,
    });
    expect(budget(47).showPlanOverlay).toBe(false);
    expect(budget(48)).toMatchObject({ showPlanOverlay: true, overlayPlanWidth: 32, overlayReserveWidth: 0, transcriptContentWidth: 48 });
    expect(budget(55)).toMatchObject({ showPlanOverlay: true, overlayPlanWidth: 32, overlayReserveWidth: 0, transcriptContentWidth: 55 });
    expect(budget(56)).toMatchObject({ showPlanOverlay: true, overlayPlanWidth: 32, overlayReserveWidth: 32, transcriptContentWidth: 24 });
  });

  it("moves focus away from a plan hidden by a narrow resize", () => {
    expect(focusAfterPlanSuppression("plan", false)).toBe("transcript");
    expect(focusAfterPlanSuppression("plan", true)).toBeUndefined();
    expect(focusAfterPlanSuppression("composer", false)).toBeUndefined();
  });

  it("restores normal budgets after tiny transitional frames", () => {
    const transition = [0, 20, 100, 20, 100].map((terminalWidth) =>
      appWidthBudget({
        terminalWidth,
        planPresent: true,
        planPlacement: "overlay",
        requestedSplitPlanWidth: 0,
      }),
    );

    expect(transition[0]?.chatContentWidth).toBe(0);
    expect(transition[1]?.chatContentWidth).toBe(20);
    expect(transition[2]).toMatchObject({
      contentInnerWidth: 100,
      overlayPlanWidth: 35,
      overlayReserveWidth: 35,
      chatContentWidth: 65,
      transcriptContentWidth: 65,
    });
    expect(transition[3]?.chatContentWidth).toBe(20);
    expect(transition[4]).toEqual(transition[2]);
  });
});
