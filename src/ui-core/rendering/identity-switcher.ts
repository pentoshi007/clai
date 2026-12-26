import { identityMeta, nextIdentity, type Identity } from "../../identity.js";
import type { StatusDensity } from "./context-limit.js";
import {
  armedCancelHint,
  idleHintIds,
  statusDensityForWidth,
  stopSubagentsHint,
  type IdleHintId,
} from "./status-segments.js";

const IDLE_HINT_WIDTHS: Readonly<Record<IdleHintId, number>> = {
  commands: 1,
  "cut-draft": 10,
  "clear-draft": 12,
  thinking: 15,
  output: 13,
};

export interface IdleLeftSegmentsInput {
  readonly width: number;
  readonly hasDraft: boolean;
  readonly cancelArmed: boolean;
  readonly runningSubagents: number;
  readonly hasActivePlan: boolean;
  readonly planVisible: boolean;
  readonly queued: number;
}

export function idleLeftSegmentsWidth(input: IdleLeftSegmentsInput): number {
  const density = statusDensityForWidth(input.width);
  const widths: number[] = [];
  if (input.cancelArmed) widths.push(armedCancelHint().length);
  else if (input.runningSubagents > 0) widths.push(stopSubagentsHint().length);
  for (const id of idleHintIds(density, input.hasDraft)) widths.push(IDLE_HINT_WIDTHS[id]);
  if (density !== "xs" && input.hasActivePlan && !input.planVisible) widths.push(12);
  if (density !== "xs" && input.queued > 0) {
    widths.push(density === "sm" ? `${input.queued}q`.length : `${input.queued} queued`.length);
  }
  if (widths.length === 0) return 0;
  return widths.reduce((total, width) => total + width, 0) + (widths.length - 1) * 3;
}

export function identitySwitcherFits(input: {
  readonly identity: Identity;
  readonly width: number;
  readonly unicode: boolean;
  readonly rightMetricsWidth: number;
  readonly contextGap: number;
  readonly leftSegmentsWidth: number;
}): boolean {
  const pills = identitySwitcherPills(input.identity, {
    compact: input.width < IDENTITY_SWITCHER_WIDE_COLUMNS,
    unicode: input.unicode,
  });
  const reservedLeft = input.leftSegmentsWidth > 0 ? input.leftSegmentsWidth + 1 : 0;
  const available = input.width - input.rightMetricsWidth - input.contextGap - reservedLeft;
  return identitySwitcherTotalWidth(pills) + 1 <= available;
}

export interface IdentitySwitcherState {
  readonly historyLength: number;
  readonly running: boolean;
  readonly compacting: boolean;
}

export function showIdentitySwitcher(state: IdentitySwitcherState): boolean {
  return state.historyLength === 0 && !state.running && !state.compacting;
}

export const IDENTITY_SWITCHER_WIDE_COLUMNS = 68;

export function identitySwitchHintLabel(
  identity: Identity,
  options?: { readonly kittyKeyboard?: boolean | undefined },
): string {
  const key = options?.kittyKeyboard ? "ctrl+I" : "F6";
  return `${key}:${identityMeta(nextIdentity(identity)).label}`;
}

export interface IdentitySwitcherPill {
  readonly identity: Identity;
  readonly label: string;
  readonly active: boolean;
  readonly text: string;
}

export function identitySwitcherPills(
  active: Identity,
  options: { readonly compact: boolean; readonly unicode: boolean },
): readonly IdentitySwitcherPill[] {
  return (["developer", "hacker"] as const).map((identity) => {
    const meta = identityMeta(identity);
    const label = options.compact ? meta.shortLabel : meta.label;
    const isActive = identity === active;
    const marker = options.unicode
      ? (isActive ? "●" : "○")
      : (isActive ? "*" : "o");
    return {
      identity,
      label,
      active: isActive,
      text: `${marker} ${label}`,
    };
  });
}

export function identitySwitcherPillWidth(pill: IdentitySwitcherPill): number {
  return pill.text.length + 2;
}

export function identitySwitcherTotalWidth(
  pills: readonly IdentitySwitcherPill[],
): number {
  return pills.reduce((total, pill) => total + identitySwitcherPillWidth(pill), 0);
}

export interface IdentityStatusBadge {
  readonly text: string;
  readonly solid: boolean;
}

export function identityStatusBadge(
  identity: Identity,
  density: StatusDensity,
  unicode: boolean,
): IdentityStatusBadge | undefined {
  if (identity !== "hacker") return undefined;
  if (density === "lg") return { text: "HACKER", solid: true };
  if (density === "xs") return { text: unicode ? "●" : "*", solid: false };
  return { text: "HACK", solid: true };
}
