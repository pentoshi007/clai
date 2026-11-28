import type { SelectionState } from "../../ui-core/controllers/selection-controller.js";
import {
  compareSemanticAnchors,
  type SemanticAnchor,
  type SemanticBlock,
  type SemanticCell,
  type SemanticDocument,
} from "../../ui-core/state/semantic-document.js";
import type { FeedBlock } from "./feed-blocks.js";
import type { TranscriptWindow, TranscriptWindowRow } from "./transcript-window.js";
import { graphemes, plainText } from "../render/ansi-text.js";
import { layoutWidth } from "../render/measure.js";

export interface TranscriptPointerGeometry {
  readonly left: number;
  readonly top: number;
}

export interface SelectionSpan {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function displayLine(line: string): string {
  return plainText(line).replace(/[ \t]+$/, "");
}

interface BlockTextLayout {
  readonly text: string;
  readonly lineStarts: readonly number[];
}

interface TableFrame {
  readonly columns: readonly number[];
  readonly rows: readonly (readonly [number, number])[];
}

interface TableCellRegion {
  readonly block: FeedBlock;
  readonly columns: readonly number[];
  readonly column: number;
  readonly first: number;
  readonly last: number;
}

interface CellBounds {
  readonly start: number;
  readonly end: number;
}

const layouts = new WeakMap<readonly string[], BlockTextLayout>();
const semanticBlocks = new WeakMap<FeedBlock, SemanticBlock>();
const documentBlocks = new WeakMap<SemanticDocument, readonly FeedBlock[]>();
const documentIndex = new WeakMap<SemanticDocument, Map<string, FeedBlock>>();
const tableFrames = new WeakMap<readonly string[], ReadonlyMap<number, TableFrame>>();
const NO_TABLES: ReadonlyMap<number, TableFrame> = new Map();

function blockLayout(block: FeedBlock): BlockTextLayout {
  const lines = block.lines ?? [];
  let layout = layouts.get(lines);
  if (!layout) {
    const plain = lines.map(displayLine);
    const lineStarts: number[] = [];
    let offset = 0;
    for (const line of plain) {
      lineStarts.push(offset);
      offset += line.length + 1;
    }
    layout = { text: plain.join("\n"), lineStarts };
    layouts.set(lines, layout);
  }
  return layout;
}

function blockText(block: FeedBlock): string {
  return blockLayout(block).text;
}

function semanticBlock(block: FeedBlock): SemanticBlock {
  let semantic = semanticBlocks.get(block);
  if (!semantic) {
    semantic = {
      id: block.key ?? block.itemId,
      get text() { return blockText(block); },
      rangeText: (start, end) => tableCellText(block, start, end),
    };
    semanticBlocks.set(block, semantic);
  }
  return semantic;
}

export function classicTranscriptDocument(
  blocks: readonly FeedBlock[],
): SemanticDocument {
  const document = { blocks: blocks.map(semanticBlock) };
  documentBlocks.set(document, blocks);
  return document;
}

function feedBlock(document: SemanticDocument, blockId: string): FeedBlock | undefined {
  let index = documentIndex.get(document);
  if (!index) {
    index = new Map((documentBlocks.get(document) ?? []).map((block) => [block.key ?? block.itemId, block]));
    documentIndex.set(document, index);
  }
  return index.get(blockId);
}

function layoutLine(block: FeedBlock, index: number): string | undefined {
  const { lineStarts, text } = blockLayout(block);
  const start = lineStarts[index];
  if (start === undefined) return undefined;
  const next = lineStarts[index + 1];
  return text.slice(start, next === undefined ? text.length : next - 1);
}

function lineAt(block: FeedBlock, offset: number): number {
  const { lineStarts } = blockLayout(block);
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid]! <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

function borderDividers(line: string, corners: string): number[] | undefined {
  const left = line.indexOf(corners[0]!);
  if (left < 0 || !line.endsWith(corners[2]!)) return undefined;
  const indent = layoutWidth(line.slice(0, left)) - left;
  const dividers: number[] = [];
  for (let index = left; index < line.length; index += 1) {
    const char = line[index];
    if (char === corners[0] || char === corners[1] || char === corners[2]) dividers.push(index + indent);
    else if (char !== "─") return undefined;
  }
  return dividers.length >= 2 ? dividers : undefined;
}

function matchesBorder(line: string, dividers: readonly number[], corners: string): boolean {
  const found = borderDividers(line, corners);
  return found !== undefined && found.length === dividers.length && found.every((divider, index) => divider === dividers[index]);
}

function lineDividers(line: string, columns: readonly number[]): readonly number[] | undefined {
  if (line.length === columns.at(-1)! + 1 && columns.every((column) => line[column] === "│")) return columns;
  const dividers: number[] = [];
  let width = 0;
  let offset = 0;
  for (const grapheme of graphemes(line)) {
    if (width === columns[dividers.length]) {
      if (grapheme !== "│") return undefined;
      dividers.push(offset);
    }
    width += layoutWidth(grapheme);
    offset += grapheme.length;
  }
  return dividers.length === columns.length && dividers.at(-1) === line.length - 1 ? dividers : undefined;
}

function isSpacer(line: string, dividers: readonly number[]): boolean {
  return dividers.every((divider, index) => index === dividers.length - 1 || line.slice(divider + 1, dividers[index + 1]).trim() === "");
}

function scanTable(block: FeedBlock, top: number, dividers: readonly number[], frames: Map<number, TableFrame>): number {
  const rows: (readonly [number, number])[] = [];
  const members: number[] = [];
  let open: number | undefined;
  const close = (line: number): void => {
    if (open !== undefined) rows.push([open, line - 1]);
    open = undefined;
  };
  for (let line = top + 1; ; line += 1) {
    const text = layoutLine(block, line);
    if (text === undefined) return line;
    const cells = lineDividers(text, dividers);
    if (cells) {
      if (isSpacer(text, cells)) close(line);
      else open ??= line;
      members.push(line);
    } else if (matchesBorder(text, dividers, "├┼┤")) {
      close(line);
    } else {
      if (!matchesBorder(text, dividers, "└┴┘")) return line;
      close(line);
      const frame = { columns: dividers, rows };
      for (const member of members) frames.set(member, frame);
      return line + 1;
    }
  }
}

function blockTables(block: FeedBlock): ReadonlyMap<number, TableFrame> {
  const lines = block.lines ?? [];
  let frames = tableFrames.get(lines);
  if (!frames) {
    const found = new Map<number, TableFrame>();
    for (let line = 0; line < lines.length;) {
      const text = layoutLine(block, line);
      const dividers = text?.includes("┌") ? borderDividers(text, "┌┬┐") : undefined;
      line = dividers ? scanTable(block, line, dividers, found) : line + 1;
    }
    frames = found.size > 0 ? found : NO_TABLES;
    tableFrames.set(lines, frames);
  }
  return frames;
}

function cellColumn(dividers: readonly number[], column: number): number {
  return dividers.findIndex((divider, index) => index < dividers.length - 1 && column > divider && column <= dividers[index + 1]!);
}

function rowDividers(block: FeedBlock, line: number, columns: readonly number[]): readonly number[] {
  return lineDividers(layoutLine(block, line) ?? "", columns) ?? columns;
}

function tableCellRegion(block: FeedBlock, offset: number): TableCellRegion | undefined {
  const line = lineAt(block, offset);
  const frame = blockTables(block).get(line);
  const row = frame?.rows.find(([first, last]) => line >= first && line <= last);
  if (!frame || !row) return undefined;
  const column = cellColumn(rowDividers(block, line, frame.columns), offset - lineStart(block, line));
  return column < 0 ? undefined : { block, columns: frame.columns, column, first: row[0], last: row[1] };
}

function cellBounds(region: TableCellRegion, line: number): CellBounds {
  const text = layoutLine(region.block, line) ?? "";
  const dividers = rowDividers(region.block, line, region.columns);
  const base = lineStart(region.block, line);
  const left = dividers[region.column]! + 1;
  const inner = text.slice(left, dividers[region.column + 1]);
  const start = left + inner.length - inner.trimStart().length;
  return { start: base + start, end: base + start + inner.trim().length };
}

function regionContains(region: TableCellRegion, offset: number): boolean {
  const line = lineAt(region.block, offset);
  if (line < region.first || line > region.last) return false;
  return cellColumn(rowDividers(region.block, line, region.columns), offset - lineStart(region.block, line)) === region.column;
}

function rangeRegion(block: FeedBlock, start: number, end: number): TableCellRegion | undefined {
  const region = tableCellRegion(block, start);
  return region && regionContains(region, end) ? region : undefined;
}

function tableCellText(block: FeedBlock, start: number, end: number): string | undefined {
  const region = rangeRegion(block, start, end);
  if (!region) return undefined;
  const parts: string[] = [];
  for (let line = lineAt(block, start); line <= lineAt(block, end); line += 1) {
    const bounds = cellBounds(region, line);
    const text = blockText(block).slice(Math.max(start, bounds.start), Math.min(end, bounds.end));
    if (text) parts.push(text);
  }
  return parts.join(" ");
}

export function confineToTableCell(
  document: SemanticDocument,
  pressed: SemanticCell,
  cell: SemanticCell,
): SemanticCell {
  const block = feedBlock(document, pressed.start.blockId);
  const region = block && tableCellRegion(block, pressed.start.offset);
  if (!region) return cell;
  const blockId = pressed.start.blockId;
  const at = (offset: number): SemanticCell => ({ start: { blockId, offset }, end: { blockId, offset } });
  const first = cellBounds(region, region.first);
  const last = cellBounds(region, region.last);
  if (compareSemanticAnchors(document, cell.start, { blockId, offset: first.start }) < 0) return at(first.start);
  if (compareSemanticAnchors(document, cell.start, { blockId, offset: last.end }) > 0) return at(last.end);
  const bounds = cellBounds(region, lineAt(block, cell.start.offset));
  if (cell.start.offset < bounds.start) return at(bounds.start);
  if (cell.start.offset >= bounds.end) return at(bounds.end);
  return cell;
}

function lineStart(block: FeedBlock, lineIndex: number): number {
  const { lineStarts, text } = blockLayout(block);
  if (lineIndex < lineStarts.length) return lineStarts[Math.max(0, lineIndex)]!;
  const end = lineStarts.length > 0 ? text.length + 1 : 0;
  return end + lineIndex - lineStarts.length;
}

function cellAtColumn(text: string, column: number): { start: number; end: number } {
  const target = Math.max(0, column);
  let width = 0;
  let offset = 0;
  for (const grapheme of graphemes(text)) {
    const next = width + layoutWidth(grapheme);
    if (target < next) return { start: offset, end: offset + grapheme.length };
    width = next;
    offset += grapheme.length;
  }
  return { start: offset, end: offset };
}

function cellForRow(row: TranscriptWindowRow, column: number): SemanticCell {
  const blockId = row.block.key ?? row.block.itemId;
  if (row.lineIndex === undefined) {
    const end = { blockId, offset: blockText(row.block).length };
    return { start: end, end };
  }
  const base = lineStart(row.block, row.lineIndex);
  const cell = cellAtColumn(displayLine(row.line), column);
  return {
    start: { blockId, offset: base + cell.start },
    end: { blockId, offset: base + cell.end },
  };
}

export function cellAtTranscriptPointer(
  window: TranscriptWindow,
  x: number,
  y: number,
  geometry: TranscriptPointerGeometry,
  clamp = false,
): SemanticCell | undefined {
  if (window.rows.length === 0) return undefined;
  const relativeY = y - geometry.top;
  if (!clamp && (relativeY < 0 || relativeY >= window.viewportRows)) return undefined;
  const rowIndex = Math.max(0, Math.min(window.rows.length - 1, relativeY));
  const row = window.rows[rowIndex];
  if (!row) return undefined;
  return cellForRow(row, x - geometry.left);
}

export function anchorAtTranscriptPointer(
  window: TranscriptWindow,
  x: number,
  y: number,
  geometry: TranscriptPointerGeometry,
  clamp = false,
): SemanticAnchor | undefined {
  return cellAtTranscriptPointer(window, x, y, geometry, clamp)?.start;
}

function orderedRange(
  document: SemanticDocument,
  state: SelectionState,
): readonly [SemanticAnchor, SemanticAnchor] | undefined {
  const range = state.range;
  if (!range || range.pane !== "transcript") return undefined;
  return compareSemanticAnchors(document, range.anchor, range.focus) <= 0
    ? [range.anchor, range.focus]
    : [range.focus, range.anchor];
}

export function selectionSpanForRow(
  row: TranscriptWindowRow,
  document: SemanticDocument,
  state: SelectionState,
): SelectionSpan | undefined {
  if (row.lineIndex === undefined) return undefined;
  const range = orderedRange(document, state);
  if (!range) return undefined;
  const text = displayLine(row.line);
  const startOffset = lineStart(row.block, row.lineIndex);
  const blockId = row.block.key ?? row.block.itemId;
  const rowStart = { blockId, offset: startOffset };
  const rowEnd = { blockId, offset: startOffset + text.length };
  const [selectionStart, selectionEnd] = range;
  if (
    compareSemanticAnchors(document, selectionEnd, rowStart) <= 0 ||
    compareSemanticAnchors(document, selectionStart, rowEnd) >= 0
  ) {
    return undefined;
  }
  const start =
    compareSemanticAnchors(document, selectionStart, rowStart) <= 0
      ? 0
      : Math.max(0, selectionStart.offset - startOffset);
  const end =
    compareSemanticAnchors(document, selectionEnd, rowEnd) >= 0
      ? text.length
      : Math.min(text.length, selectionEnd.offset - startOffset);
  const region = selectionStart.blockId === blockId && selectionEnd.blockId === blockId
    ? rangeRegion(row.block, selectionStart.offset, selectionEnd.offset)
    : undefined;
  if (region) {
    if (row.lineIndex < region.first || row.lineIndex > region.last) return undefined;
    const bounds = cellBounds(region, row.lineIndex);
    const clippedStart = Math.max(start, bounds.start - startOffset);
    const clippedEnd = Math.min(end, bounds.end - startOffset);
    return clippedEnd > clippedStart ? { text, start: clippedStart, end: clippedEnd } : undefined;
  }
  if (end <= start) return undefined;
  return { text, start, end };
}
