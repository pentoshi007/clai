
export type LayoutDensity = "compact" | "single" | "wide";
export type PlanPlacement = "hidden" | "overlay" | "split";

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface LayoutInput {
  readonly columns: number;
  readonly rows: number;
  readonly planVisible?: boolean | "auto" | undefined;
  readonly splitEnabled?: boolean | undefined;
}

export interface LayoutModel {
  readonly density: LayoutDensity;
  readonly columns: number;
  readonly rows: number;
  readonly showOptionalChrome: boolean;
  readonly statusCondensed: boolean;
  readonly chat: Rect;
  readonly composer: Rect;
  readonly status: Rect;
  readonly plan: Rect & { readonly placement: PlanPlacement };
  readonly overlay: Rect;
}

export const COMPACT_MAX_COLS = 79;
export const SINGLE_MAX_COLS = 119;

/**
 * Whether the footer shows the cwd and git branch. Both frontends follow the
 * tasks pane's auto-show width rule, whether or not a plan exists.
 */
export function footerShowsLocation(terminalColumns: number): boolean {
  return terminalColumns > SINGLE_MAX_COLS;
}
export const MIN_ROWS_FOR_STANDARD = 20;
export const PLAN_MIN_WIDTH = 33;
export const PLAN_MAX_WIDTH = 48;
export const PLAN_SPLIT_SHARE = 0.325;
export const PLAN_OVERLAY_SHARE = 0.37;
export const CHAT_MIN_WIDTH_SPLIT = 72;
export const DIVIDER_WIDTH = 1;
export const MIN_CHAT_ROWS = 6;
export const STATUS_HEIGHT = 1;
export const COMPOSER_MAX_HEIGHT = 18;
export const COMPOSER_MIN_HEIGHT = 1;
export const COMPOSER_PREFERRED_HEIGHT = 1;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function classifyDensity(columns: number, rows: number): LayoutDensity {
  if (columns <= COMPACT_MAX_COLS || rows < MIN_ROWS_FOR_STANDARD) {
    return "compact";
  }
  if (columns <= SINGLE_MAX_COLS) return "single";
  return "wide";
}

function computeVertical(rows: number): {
  statusHeight: number;
  composerHeight: number;
  chatHeight: number;
  chatY: number;
  showOptionalChrome: boolean;
} {
  const usableRows = Math.max(rows, 0);
  if (usableRows === 0) {
    return {
      statusHeight: 0,
      composerHeight: 0,
      chatHeight: 0,
      chatY: 0,
      showOptionalChrome: false,
    };
  }
  if (usableRows === 1) {
    return {
      statusHeight: 0,
      composerHeight: 1,
      chatHeight: 0,
      chatY: 0,
      showOptionalChrome: false,
    };
  }

  const statusHeight = usableRows >= STATUS_HEIGHT ? STATUS_HEIGHT : 0;
  let composerHeight = COMPOSER_PREFERRED_HEIGHT;

  const roomForPreferred =
    statusHeight + COMPOSER_PREFERRED_HEIGHT + MIN_CHAT_ROWS;
  const showOptionalChrome = usableRows >= roomForPreferred;

  if (!showOptionalChrome) {
    const remaining = Math.max(usableRows - statusHeight, 0);
    const nonComposer = Math.min(MIN_CHAT_ROWS, Math.max(remaining - COMPOSER_MIN_HEIGHT, 0));
    composerHeight = clamp(
      remaining - nonComposer,
      Math.min(COMPOSER_MIN_HEIGHT, remaining),
      Math.min(COMPOSER_PREFERRED_HEIGHT, remaining),
    );
  }

  const chatHeight = Math.max(usableRows - statusHeight - composerHeight, 0);
  return {
    statusHeight,
    composerHeight,
    chatHeight,
    chatY: statusHeight,
    showOptionalChrome,
  };
}

function resolvePlan(
  columns: number,
  density: LayoutDensity,
  planVisible: boolean | "auto",
  splitEnabled: boolean,
): { placement: PlanPlacement; planWidth: number; chatWidth: number } {
  const unsplit = {
    placement: planVisible === true ? "overlay" : "hidden",
    planWidth: 0,
    chatWidth: columns,
  } as const;
  if (!planVisible || density !== "wide" || !splitEnabled) return unsplit;
  const desired = clamp(
    Math.floor(columns * PLAN_SPLIT_SHARE) - 1,
    PLAN_MIN_WIDTH,
    PLAN_MAX_WIDTH,
  );
  const chatWidth = columns - desired - DIVIDER_WIDTH;
  if (chatWidth >= CHAT_MIN_WIDTH_SPLIT) {
    return { placement: "split", planWidth: desired, chatWidth };
  }
  const shrunkPlan = columns - DIVIDER_WIDTH - CHAT_MIN_WIDTH_SPLIT;
  if (shrunkPlan >= PLAN_MIN_WIDTH) {
    return {
      placement: "split",
      planWidth: shrunkPlan,
      chatWidth: CHAT_MIN_WIDTH_SPLIT,
    };
  }
  return unsplit;
}

export function computeLayout(input: LayoutInput): LayoutModel {
  const columns = Math.max(input.columns, 0);
  const rows = Math.max(input.rows, 0);
  const density = classifyDensity(columns, rows);
  const planVisible = input.planVisible ?? false;
  const splitEnabled = input.splitEnabled ?? false;

  const vertical = computeVertical(rows);
  const plan = resolvePlan(columns, density, planVisible, splitEnabled);

  const chat: Rect = {
    x: 0,
    y: vertical.chatY,
    width: plan.chatWidth,
    height: vertical.chatHeight,
  };

  const planRect: Rect & { placement: PlanPlacement } =
    plan.placement === "split"
      ? {
          placement: "split",
          x: plan.chatWidth + DIVIDER_WIDTH,
          y: vertical.chatY,
          width: plan.planWidth,
          height: vertical.chatHeight,
        }
      : {
          placement: plan.placement,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
        };

  const composer: Rect = {
    x: 0,
    y: vertical.chatY + vertical.chatHeight,
    width: columns,
    height: vertical.composerHeight,
  };

  const status: Rect = {
    x: 0,
    y: 0,
    width: columns,
    height: vertical.statusHeight,
  };

  const overlay: Rect = { x: 0, y: 0, width: columns, height: rows };

  return {
    density,
    columns,
    rows,
    showOptionalChrome: vertical.showOptionalChrome,
    statusCondensed: density !== "wide",
    chat,
    composer,
    status,
    plan: planRect,
    overlay,
  };
}
