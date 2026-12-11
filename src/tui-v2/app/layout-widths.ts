import {
  PLAN_MAX_WIDTH,
  PLAN_MIN_WIDTH,
  PLAN_OVERLAY_SHARE,
  type PlanPlacement,
} from "../../ui-core/layout/compute-layout.js";

const PREFERRED_CHAT_WIDTH = 24;
const MIN_OVERLAY_COLS = 48;
const TASK_PANE_TRIM = 1;
const APP_HORIZONTAL_PADDING = 0;

export interface AppWidthBudgetInput {
  readonly terminalWidth: number;
  readonly planPresent: boolean;
  readonly planPlacement: PlanPlacement;
  readonly requestedSplitPlanWidth: number;
}

export interface AppWidthBudget {
  readonly terminalWidth: number;
  readonly horizontalPadding: number;
  readonly contentInnerWidth: number;
  readonly planChatGap: number;
  readonly splitPlanWidth: number;
  readonly overlayPlanWidth: number;
  readonly overlayReserveWidth: number;
  readonly chatContentWidth: number;
  readonly transcriptContentWidth: number;
  readonly showPlanOverlay: boolean;
}

function boundedInteger(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

export function appWidthBudget(input: AppWidthBudgetInput): AppWidthBudget {
  const terminalWidth = boundedInteger(input.terminalWidth);
  const horizontalPadding = APP_HORIZONTAL_PADDING;
  const contentInnerWidth = Math.max(0, terminalWidth - horizontalPadding * 2);
  const preferredChatWidth = Math.min(PREFERRED_CHAT_WIDTH, contentInnerWidth);

  const availableForPlan = contentInnerWidth - preferredChatWidth;

  let splitPlanWidth = 0;
  let overlayPlanWidth = 0;
  let overlayReserveWidth = 0;

  if (input.planPresent && input.planPlacement === "split") {
    const requestedWidth = Math.min(boundedInteger(input.requestedSplitPlanWidth), availableForPlan);
    splitPlanWidth = Math.max(0, requestedWidth - TASK_PANE_TRIM);
  } else if (
    input.planPresent &&
    input.planPlacement === "overlay" &&
    contentInnerWidth >= MIN_OVERLAY_COLS
  ) {
    overlayPlanWidth = Math.min(
      PLAN_MAX_WIDTH,
      Math.max(PLAN_MIN_WIDTH, Math.floor(terminalWidth * PLAN_OVERLAY_SHARE) - 1),
    ) - TASK_PANE_TRIM;
    if (availableForPlan >= PLAN_MIN_WIDTH - TASK_PANE_TRIM) {
      overlayPlanWidth = Math.min(overlayPlanWidth, availableForPlan);
      overlayReserveWidth = overlayPlanWidth;
    }
  }

  const chatContentWidth = contentInnerWidth - splitPlanWidth - overlayReserveWidth;
  return {
    terminalWidth,
    horizontalPadding,
    contentInnerWidth,
    planChatGap: 0,
    splitPlanWidth,
    overlayPlanWidth,
    overlayReserveWidth,
    chatContentWidth,
    transcriptContentWidth: chatContentWidth,
    showPlanOverlay: overlayPlanWidth > 0,
  };
}

export function focusAfterPlanSuppression(
  focusContext: string,
  planRendered: boolean,
): "transcript" | undefined {
  return focusContext === "plan" && !planRendered ? "transcript" : undefined;
}
