import { identityMeta, nextIdentity, type Identity } from "../../identity.js";
import type { StatusDensity } from "./context-limit.js";

export interface IdentitySwitcherState {
  readonly historyLength: number;
  readonly running: boolean;
  readonly compacting: boolean;
}

export function showIdentitySwitcher(state: IdentitySwitcherState): boolean {
  return state.historyLength === 0 && !state.running && !state.compacting;
}

export const IDENTITY_SWITCHER_WIDE_COLUMNS = 68;

export function identitySwitchHintLabel(identity: Identity): string {
  return `ctrl+I:${identityMeta(nextIdentity(identity)).label}`;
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
