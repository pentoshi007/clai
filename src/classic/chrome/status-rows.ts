import type { ContextUsageSnapshot } from "../../llm/token-usage.js";
import type { Identity } from "../../identity.js";
import type { StatusDensity } from "../../ui-core/rendering/context-limit.js";
import {
  IDENTITY_SWITCHER_WIDE_COLUMNS,
  identityStatusBadge,
  identitySwitcherPills,
  showIdentitySwitcher,
  type IdentityStatusBadge,
  type IdentitySwitcherPill,
} from "../../ui-core/rendering/identity-switcher.js";
import type { GenerationProgress } from "../../llm/generation-metrics.js";
import { footerMetrics } from "../../ui-core/rendering/footer-metrics.js";
import {
  armedCancelHint,
  busyCancelHint,
  formatActivity,
  idleHintIds,
  spinnerFrame,
  statusDensityForWidth,
  stopSubagentsHint,
  tasksToggleLabel,
  type IdleHintId,
} from "../../ui-core/rendering/status-segments.js";
import { contextLimitEditorLabel, paintContextChip } from "./context-limit-editor.js";
import { footerLocation } from "./footer-location.js";
import { clipToWidth, padToWidth } from "../render/ansi-text.js";
import { layoutWidth } from "../render/measure.js";
import type { InkTheme } from "../render/ink-theme.js";
import type { StatusRowsWanted } from "./row-budget.js";

interface KeyHint {
  readonly key: string;
  readonly action: string;
}

const HINT_LABELS: Readonly<Record<IdleHintId, KeyHint>> = {
  commands: { key: "/", action: "commands" },
  "cut-draft": { key: "ctrl+X", action: "cut" },
  "clear-draft": { key: "ctrl+Q", action: "clear" },
  thinking: { key: "ctrl+T", action: "thinking" },
  output: { key: "ctrl+O", action: "output" },
};

/** `ctrl+T:thinking` with the key in a stronger shade than its action. */
function paintKeyHint(ink: InkTheme, hint: KeyHint, active: boolean): string {
  const key = active ? ink.style(hint.key, { fg: "cyan", bold: true }) : ink.fg("toolText", hint.key);
  return `${key}${ink.fg(active ? "cyan" : "hint", `:${hint.action}`)}`;
}


export const STATUS_INSET_COLUMNS = 0;
const STATUS_RIGHT_INSET_COLUMNS = STATUS_INSET_COLUMNS;

export function insetRow(text: string): string {
  const pad = " ".repeat(STATUS_INSET_COLUMNS);
  return `${pad}${text}${pad}`;
}

export interface StatusViewInput {
  readonly ink: InkTheme;
  readonly columns: number;
  readonly allocatedRows: number;
  readonly contextChip: string | undefined;
  readonly contextUsage: ContextUsageSnapshot | undefined;
  readonly generation?: GenerationProgress | undefined;
  readonly contextLimitEditing?: boolean | undefined;
  readonly contextLimitDraft?: string | undefined;
  readonly running: boolean;
  readonly compacting: boolean;
  readonly activity: string | undefined;
  readonly cancelArmed: boolean;
  readonly runningSubagents?: number | undefined;
  readonly tick: number;
  readonly hasDraft: boolean;
  readonly planVisible: boolean;
  readonly hasActivePlan: boolean;
  readonly thinkingExpanded?: boolean | undefined;
  readonly outputExpanded?: boolean | undefined;
  /** Home-relative cwd, shown with the branch. */
  readonly cwd?: string | undefined;
  readonly branch?: string | undefined;
  /** Whether a wide terminal keeps the location on the right once hints fill the left. */
  readonly showLocation?: boolean | undefined;
  readonly identity?: Identity | undefined;
  readonly historyLength?: number | undefined;
}

export interface IdentitySwitcherColumnRegion {
  readonly left: number;
  readonly width: number;
}

export interface IdentitySwitcherHitColumns {
  readonly developer?: IdentitySwitcherColumnRegion | undefined;
  readonly hacker?: IdentitySwitcherColumnRegion | undefined;
}

export function formatElapsed(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
}

export function relativizeHome(path: string, home: string): string {
  if (home.length === 0 || !path.startsWith(home)) return path;
  const tail = path.slice(home.length);
  return tail.length === 0 ? "~" : `~${tail}`;
}

/** Columns between the location and the metrics, as in the OpenTUI status line. */
const LOCATION_METRICS_GAP = 3;

/** Smallest gap kept between the left hints and the right-hand group. */
const LEFT_RIGHT_GAP = 2;

const LEFT_INSET = "";

function metricSegments(input: StatusViewInput): { readonly context: string; readonly rate: string } {
  const usage: ContextUsageSnapshot = input.contextUsage ?? {
    contextTokens: 0,
    contextLimit: 0,
    lastCompletionTokens: 0,
    sessionPromptTokens: 0,
    sessionCompletionTokens: 0,
    exact: true,
  };
  const { ink } = input;
  const metrics = footerMetrics(usage, input.generation, input.columns, ink.unicode);
  return {
    context: metrics.context ? paintContextChip(ink, metrics.context) : "",
    rate: metrics.rate ? ink.fg("muted", metrics.rate) : "",
  };
}

export function contextLimitChipColumns(
  input: StatusViewInput,
): { readonly left: number; readonly width: number } | undefined {
  if (input.contextLimitEditing || input.allocatedRows <= 0) return undefined;
  const columns = Math.max(1, Math.floor(input.columns));
  const contentWidth = Math.max(1, columns - STATUS_INSET_COLUMNS - STATUS_RIGHT_INSET_COLUMNS);
  const width = layoutWidth(metricSegments(input).context);
  if (width === 0 || width + 2 > contentWidth) return undefined;
  return { left: columns - STATUS_RIGHT_INSET_COLUMNS - width, width };
}

function separator(input: StatusViewInput): string {
  return input.ink.fg("muted", ` ${input.ink.glyphs.separator} `);
}

/** A left-hand status segment; lower `rank` wins space when the row is narrow. */
interface Segment {
  readonly text: string;
  readonly rank: number;
}

/** Live state first, then pending work, then static toggles and key hints. */
const RANK = { live: 0, cancel: 1, tasks: 2, hint: 3 } as const;

/**
 * Chooses segments by rank until the budget is spent, then joins the chosen
 * ones in their display order, so a narrow row drops the least important
 * segment rather than whatever happens to come last.
 */
export function fitSegments(
  segments: readonly Segment[],
  budget: number,
  separator: string,
): string {
  const separatorWidth = layoutWidth(separator);
  const candidates = segments
    .map((segment, order) => ({ ...segment, order, width: layoutWidth(segment.text) }))
    .filter((segment) => segment.width > 0);
  const chosen = new Set<number>();
  let used = 0;
  for (const segment of [...candidates].sort((a, b) => a.rank - b.rank || a.order - b.order)) {
    const cost = segment.width + (chosen.size > 0 ? separatorWidth : 0);
    if (used + cost > budget) continue;
    chosen.add(segment.order);
    used += cost;
  }
  return candidates
    .filter((segment) => chosen.has(segment.order))
    .map((segment) => segment.text)
    .join(separator);
}

function tasksSegment(input: StatusViewInput): string {
  if (!(input.hasActivePlan || input.planVisible)) return "";
  const action = tasksToggleLabel(input.planVisible, "lg").toLowerCase();
  return paintKeyHint(input.ink, { key: "ctrl+H", action }, input.planVisible);
}

function paintAccentHint(ink: InkTheme, text: string): string {
  return ink.style(text, { fg: "cyan", bg: "chip", bold: true });
}

function idleCancelHint(input: StatusViewInput): string {
  if (input.cancelArmed) return paintAccentHint(input.ink, armedCancelHint());
  return (input.runningSubagents ?? 0) > 0 ? paintAccentHint(input.ink, stopSubagentsHint()) : "";
}

function idleSegments(input: StatusViewInput, density: StatusDensity): Segment[] {
  const { ink } = input;
  const hints = idleHintIds(density, input.hasDraft).map((id) => {
    const active = (id === "thinking" && input.thinkingExpanded) || (id === "output" && input.outputExpanded);
    return { text: paintKeyHint(ink, HINT_LABELS[id], active === true), rank: RANK.hint };
  });
  return [
    { text: idleCancelHint(input), rank: RANK.cancel },
    ...hints,
    { text: tasksSegment(input), rank: RANK.tasks },
  ];
}

function busySegments(input: StatusViewInput, density: StatusDensity, leftBudget: number): Segment[] {
  const { ink } = input;
  const reserve = density === "sm" ? 22 : density === "xs" ? 18 : 30;
  const budget = Math.max(10, leftBudget - reserve);
  const spinner = ink.fg("spinner", spinnerFrame(input.tick, ink.unicode));
  const label = density === "xs" ? "" : input.compacting ? "compacting" : formatActivity(input.activity, budget);
  const showCancel = input.cancelArmed || (density !== "xs" && !input.compacting);
  const cancel = input.cancelArmed ? armedCancelHint() : busyCancelHint(density).short;
  return [
    { text: label === "" ? spinner : `${spinner} ${ink.fg("activity", label)}`, rank: RANK.live },
    { text: showCancel ? paintAccentHint(ink, cancel) : "", rank: RANK.cancel },
    { text: tasksSegment(input), rank: RANK.tasks },
  ];
}

export function statusRowsWanted(): StatusRowsWanted {
  return 1;
}

function paintIdentityPill(ink: InkTheme, pill: IdentitySwitcherPill): string {
  const text = ` ${pill.text} `;
  return pill.active
    ? ink.style(text, { bg: "chipTeal", fg: "white", bold: true })
    : ink.fg("muted", text);
}

function paintIdentityStatusBadge(ink: InkTheme, badge: IdentityStatusBadge): string {
  if (!badge.solid) return ink.style(badge.text, { fg: "aqua", bold: true });
  return ink.style(` ${badge.text} `, { fg: "white", bg: "chipTeal", bold: true });
}

interface IdentityRowModel {
  readonly text: string;
  readonly width: number;
  readonly regions: IdentitySwitcherHitColumns | undefined;
}

const EMPTY_IDENTITY_ROW: IdentityRowModel = { text: "", width: 0, regions: undefined };

function identitySwitcherFit(
  input: StatusViewInput,
  right: string,
  reservedWidth: number,
): IdentityRowModel | undefined {
  const columns = Math.max(1, Math.floor(input.columns));
  const contentWidth = Math.max(1, columns - STATUS_INSET_COLUMNS - STATUS_RIGHT_INSET_COLUMNS);
  const budget = Math.max(
    0,
    contentWidth - (right === "" ? 0 : layoutWidth(right) + LEFT_RIGHT_GAP) - reservedWidth,
  );
  const build = (compact: boolean): IdentityRowModel => {
    const pills = identitySwitcherPills(input.identity ?? "developer", {
      compact,
      unicode: input.ink.unicode,
    });
    const parts: string[] = [];
    const regions: { developer?: IdentitySwitcherColumnRegion; hacker?: IdentitySwitcherColumnRegion } = {};
    let column = 0;
    for (const pill of pills) {
      const painted = paintIdentityPill(input.ink, pill);
      const width = layoutWidth(painted);
      regions[pill.identity] = { left: column, width };
      parts.push(painted);
      column += width;
    }
    const text = parts.join("");
    return { text, width: layoutWidth(text), regions };
  };
  const preferred = build(columns < IDENTITY_SWITCHER_WIDE_COLUMNS);
  if (preferred.width <= budget) return preferred;
  const compact = build(true);
  return compact.width <= budget ? compact : undefined;
}

function resolveIdentityRow(input: StatusViewInput): IdentityRowModel {
  if (input.identity === undefined || input.allocatedRows <= 0) return EMPTY_IDENTITY_ROW;
  if (
    input.contextLimitEditing !== true &&
    input.historyLength !== undefined &&
    showIdentitySwitcher({
      historyLength: input.historyLength,
      running: input.running,
      compacting: input.compacting,
    })
  ) {
    const metrics = metricSegments(input);
    const right = [metrics.rate, metrics.context].filter(Boolean).join(separator(input));
    const columns = Math.max(1, Math.floor(input.columns));
    const contentWidth = Math.max(1, columns - STATUS_INSET_COLUMNS - STATUS_RIGHT_INSET_COLUMNS);
    const baseLeftBudget = Math.max(
      0,
      contentWidth - LEFT_INSET.length - (right === "" ? 0 : layoutWidth(right) + LEFT_RIGHT_GAP),
    );
    const sep = separator(input);
    const baseHints = fitSegments(
      idleSegments(input, statusDensityForWidth(input.columns)),
      baseLeftBudget,
      sep,
    );
    const reservedWidth = baseHints === "" ? 0 : layoutWidth(baseHints) + layoutWidth(sep);
    const fit = identitySwitcherFit(input, right, reservedWidth);
    if (fit) return fit;
  }
  const badge = identityStatusBadge(
    input.identity,
    statusDensityForWidth(input.columns),
    input.ink.unicode,
  );
  if (!badge) return EMPTY_IDENTITY_ROW;
  const text = paintIdentityStatusBadge(input.ink, badge);
  return { text, width: layoutWidth(text), regions: undefined };
}

function shiftIdentityRegions(
  regions: IdentitySwitcherHitColumns | undefined,
  offset: number,
): IdentitySwitcherHitColumns | undefined {
  if (!regions) return undefined;
  return {
    ...(regions.developer
      ? { developer: { left: regions.developer.left + offset, width: regions.developer.width } }
      : {}),
    ...(regions.hacker
      ? { hacker: { left: regions.hacker.left + offset, width: regions.hacker.width } }
      : {}),
  };
}

interface StatusRowLayout {
  readonly row: string;
  readonly regions: IdentitySwitcherHitColumns | undefined;
}

function composeCentered(
  left: string,
  center: IdentityRowModel,
  right: string,
  width: number,
  rightStart: number,
): StatusRowLayout {
  const leftWidth = layoutWidth(left);
  const gap = rightStart - leftWidth;
  if (center.text === "" || center.width + 2 > gap) {
    if (left === "" && right === "") return { row: "", regions: undefined };
    if (right === "") return { row: clipToWidth(left, width, ""), regions: undefined };
    const leftBudget = Math.max(0, rightStart - 1);
    return { row: `${padToWidth(clipToWidth(left, leftBudget, ""), leftBudget)} ${right}`, regions: undefined };
  }
  const centerStart = leftWidth + Math.floor((gap - center.width) / 2);
  const before = `${left}${" ".repeat(Math.max(0, centerStart - leftWidth))}`;
  const afterCenter = layoutWidth(before) + center.width;
  const tail = right === "" ? "" : `${" ".repeat(Math.max(0, rightStart - afterCenter))}${right}`;
  return { row: `${before}${center.text}${tail}`, regions: shiftIdentityRegions(center.regions, centerStart) };
}

function layoutStatusRow(input: StatusViewInput): StatusRowLayout {
  const density = statusDensityForWidth(input.columns);
  const inset = STATUS_INSET_COLUMNS;
  const outer = Math.max(1, Math.floor(input.columns));
  const width = Math.max(1, outer - inset - STATUS_RIGHT_INSET_COLUMNS);
  const { ink } = input;
  const busy = input.running || input.compacting;
  const metrics = metricSegments(input);
  const right = [metrics.rate, metrics.context].filter(Boolean).join(separator(input));
  const rightWidth = layoutWidth(right);
  const sep = separator(input);
  const sepWidth = layoutWidth(sep);
  const identity = resolveIdentityRow(input);
  const badgeCost = identity.width > 0 ? identity.width + sepWidth : 0;
  const leftBudget = Math.max(
    0,
    width - LEFT_INSET.length - badgeCost - (right === "" ? 0 : rightWidth + LEFT_RIGHT_GAP),
  );
  const rest = busy ? busySegments(input, density, leftBudget) : idleSegments(input, density);
  const hints = fitSegments(rest, leftBudget, sep);
  const locationLeads = hints === "";
  const hasLocation = input.cwd !== undefined && (locationLeads || input.showLocation === true);
  const locationBudget = locationLeads
    ? Math.max(
        0,
        width - (right === "" ? 0 : rightWidth + LEFT_RIGHT_GAP) - (identity.width > 0 ? identity.width + 2 : 0),
      )
    : Math.max(
        0,
        width - LEFT_INSET.length - badgeCost - layoutWidth(hints) - LEFT_RIGHT_GAP - (right === "" ? 0 : rightWidth + LOCATION_METRICS_GAP),
      );
  const location = hasLocation
    ? footerLocation({ ink, columns: input.columns, budget: locationBudget, path: input.cwd!, branch: input.branch })
    : "";

  if (locationLeads) {
    const rightStart = right === "" ? width : Math.max(0, width - rightWidth);
    const gap = rightStart - layoutWidth(location);
    const chosen = identity.text !== "" && identity.width + 2 <= gap
      ? identity
      : resolveIdentityBadgeOnly(input);
    return composeCentered(location, chosen, right, width, rightStart);
  }

  const rightGroup = [location, right].filter((part) => part !== "").join(" ".repeat(LOCATION_METRICS_GAP));
  const rightStart = Math.max(0, width - layoutWidth(rightGroup));
  return composeCentered(hints, identity, rightGroup, width, rightStart);
}

function resolveIdentityBadgeOnly(input: StatusViewInput): IdentityRowModel {
  if (input.identity === undefined || input.allocatedRows <= 0) return EMPTY_IDENTITY_ROW;
  const badge = identityStatusBadge(
    input.identity,
    statusDensityForWidth(input.columns),
    input.ink.unicode,
  );
  if (!badge) return EMPTY_IDENTITY_ROW;
  const text = paintIdentityStatusBadge(input.ink, badge);
  return { text, width: layoutWidth(text), regions: undefined };
}

export function identitySwitcherHitColumns(
  input: StatusViewInput,
): IdentitySwitcherHitColumns | undefined {
  return layoutStatusRow(input).regions;
}

/**
 * The footer under the composer, laid out like the OpenTUI status line:
 * activity and key hints on the left, then cwd + branch, then rate and the
 * editable context chip on the right. The mode badge lives in the composer.
 */
export function statusRows(input: StatusViewInput): readonly string[] {
  const density = statusDensityForWidth(input.columns);
  const inset = STATUS_INSET_COLUMNS;
  const outer = Math.max(1, Math.floor(input.columns));
  const width = Math.max(1, outer - inset - STATUS_RIGHT_INSET_COLUMNS);
  const { ink } = input;
  if (input.contextLimitEditing === true) {
    const editor = contextLimitEditorLabel(
      ink,
      { editing: true, draft: input.contextLimitDraft ?? "" },
      Math.max(1, width - 1),
    );
    return [insetRow(clipToWidth(`${LEFT_INSET}${editor}`, Math.max(1, width - 1), ink.glyphs.ellipsis))];
  }
  const { row } = layoutStatusRow(input);
  if (row === "") return [insetRow("")];
  return [insetRow(`${LEFT_INSET}${row}`)];
}
