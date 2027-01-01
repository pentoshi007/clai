import { AGENT_RAIL_WIDTH } from "./agent-rail.js";

type Point = readonly [number, number];
type Stroke = readonly Point[];
type Segment = readonly [Point, Point];

interface Glyph {
  readonly width: number;
  readonly strokes: readonly Stroke[];
}

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface RailArt {
  readonly columns: number;
  readonly rows: number;
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
}

export interface RailArtColors {
  readonly ink: string;
  readonly chip?: string | undefined;
}

const COLUMNS = AGENT_RAIL_WIDTH - 1;
const CELL_WIDTH = 40;
const CELL_HEIGHT = 88;
const MARGIN = 6;
const RADIUS = 18;
const PADDING = 20;
const UNIT = 5.6;
const WEIGHT = 1.7;
const TRACKING = 3.1;
const CROSS_REACH = 15;
const CROSS_WEIGHT = 10;

function arc(cx: number, cy: number, rx: number, ry: number, from: number, to: number): Stroke {
  const steps = Math.ceil(Math.abs(to - from) / 15);
  return Array.from({ length: steps + 1 }, (_, step): Point => {
    const angle = ((from + ((to - from) * step) / steps) * Math.PI) / 180;
    return [cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)];
  });
}

const ring = (cx: number, cy: number, rx: number, ry: number): Stroke => arc(cx, cy, rx, ry, 0, 360);

const GLYPHS: Readonly<Record<string, Glyph>> = {
  a: { width: 5, strokes: [ring(2.5, 7, 2.5, 3), [[5, 4], [5, 10]]] },
  b: { width: 5, strokes: [[[0, 1], [0, 10]], ring(2.5, 7, 2.5, 3)] },
  i: { width: 0, strokes: [[[0, 4.2], [0, 10]], [[0, 1.4], [0, 1.4]]] },
  m: { width: 8, strokes: [[[0, 4], [0, 10]], [...arc(2, 6, 2, 2, 180, 360), [4, 10]], [...arc(6, 6, 2, 2, 180, 360), [8, 10]]] },
  n: { width: 5, strokes: [[[0, 4], [0, 10]], [...arc(2.5, 6.5, 2.5, 2.5, 180, 360), [5, 10]]] },
  s: { width: 4.4, strokes: [[...arc(2.2, 5.5, 2.2, 1.5, 335, 90), ...arc(2.2, 8.5, 2.2, 1.5, 270, 515)]] },
  u: { width: 5, strokes: [[[0, 4], ...arc(2.5, 7.5, 2.5, 2.5, 180, 0)], [[5, 4], [5, 10]]] },
  "-": { width: 2.6, strokes: [[[0, 6.8], [2.6, 6.8]]] },
  "0": { width: 5, strokes: [ring(2.5, 5.5, 2.5, 4.5)] },
  "1": { width: 2.8, strokes: [[[0, 3.2], [2.8, 1], [2.8, 10]]] },
  "2": { width: 5, strokes: [[...arc(2.5, 3.5, 2.5, 2.5, 180, 400), [0, 10], [5, 10]]] },
  "3": { width: 5, strokes: [[...arc(2.4, 3.25, 2.3, 2.25, 200, 450), ...arc(2.5, 7.75, 2.5, 2.25, 270, 520)]] },
  "4": { width: 5, strokes: [[[3.8, 10], [3.8, 1], [0, 7.3], [5, 7.3]]] },
  "5": { width: 5, strokes: [[[4.6, 1], [0.6, 1], [0.3, 5.1], ...arc(2.4, 7, 2.6, 3, 225, 520)]] },
  "6": { width: 5, strokes: [ring(2.5, 7.25, 2.5, 2.75), arc(4.5, 7.25, 4.5, 6.25, 270, 180)] },
  "7": { width: 5, strokes: [[[0, 1], [5, 1], [1.6, 10]]] },
  "8": { width: 5, strokes: [ring(2.5, 3.25, 2.1, 2.25), ring(2.5, 7.75, 2.5, 2.25)] },
  "9": { width: 5, strokes: [ring(2.5, 3.75, 2.5, 2.75), arc(0.5, 3.75, 4.5, 6.25, 0, 90)] },
};

const segmentsOf = (stroke: Stroke): readonly Segment[] => stroke.slice(1).map((end, index) => [stroke[index]!, end]);

function segmentDistance(x: number, y: number, [[ax, ay], [bx, by]]: Segment): number {
  const [dx, dy] = [bx - ax, by - ay];
  const length = dx * dx + dy * dy;
  const along = length ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length)) : 0;
  return Math.hypot(x - ax - along * dx, y - ay - along * dy);
}

function boxDistance(x: number, y: number, { left, top, right, bottom }: Box): number {
  const dx = Math.max(left + RADIUS - x, 0, x - right + RADIUS);
  const dy = Math.max(top + RADIUS - y, 0, y - bottom + RADIUS);
  return Math.hypot(dx, dy) - RADIUS;
}

const coverage = (distance: number): number => Math.max(0, Math.min(1, 0.5 - distance));

function strokeMask(width: number, height: number, segments: readonly Segment[], radius: number): Float32Array {
  const mask = new Float32Array(width * height);
  for (const segment of segments) {
    const [[ax, ay], [bx, by]] = segment;
    const right = Math.min(width, Math.ceil(Math.max(ax, bx) + radius + 1));
    const bottom = Math.min(height, Math.ceil(Math.max(ay, by) + radius + 1));
    for (let y = Math.max(0, Math.floor(Math.min(ay, by) - radius - 1)); y < bottom; y++) {
      for (let x = Math.max(0, Math.floor(Math.min(ax, bx) - radius - 1)); x < right; x++) {
        const index = y * width + x;
        mask[index] = Math.max(mask[index]!, coverage(segmentDistance(x + 0.5, y + 0.5, segment) - radius));
      }
    }
  }
  return mask;
}

const channels = (hex: string): readonly number[] => [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));

function paint(rows: number, segments: readonly Segment[], weight: number, colors: RailArtColors): RailArt {
  const [width, height] = [COLUMNS * CELL_WIDTH, rows * CELL_HEIGHT];
  const chip: Box = { left: MARGIN, top: MARGIN, right: width - MARGIN, bottom: height - MARGIN };
  const mask = strokeMask(width, height, segments, weight / 2);
  const ink = channels(colors.ink);
  const fill = colors.chip === undefined ? ink : channels(colors.chip);
  const pixels = new Uint8Array(width * height * 4);
  for (let index = 0; index < mask.length; index++) {
    const behind = colors.chip === undefined ? 0 : coverage(boxDistance((index % width) + 0.5, Math.floor(index / width) + 0.5, chip));
    const front = mask[index]!;
    const alpha = front + behind * (1 - front);
    if (!alpha) continue;
    const mix = front / alpha;
    pixels.set([...ink.map((value, channel) => Math.round(value * mix + fill[channel]! * (1 - mix))), Math.round(alpha * 255)], index * 4);
  }
  return { columns: COLUMNS, rows, width, height, pixels };
}

export function labelArt(label: string, colors: RailArtColors): RailArt {
  const glyphs = [...label].map((character) => GLYPHS[character]!);
  const length = (glyphs.reduce((sum, glyph) => sum + glyph.width + TRACKING, -TRACKING) + WEIGHT) * UNIT;
  const rows = Math.ceil((length + 2 * (PADDING + MARGIN)) / CELL_HEIGHT);
  const ys = glyphs.flatMap((glyph) => glyph.strokes.flatMap((stroke) => stroke.map(([, y]) => y)));
  const middle = (Math.min(...ys) + Math.max(...ys)) / 2;
  let advance = (rows * CELL_HEIGHT - length) / 2 / UNIT + WEIGHT / 2;
  const segments = glyphs.flatMap((glyph) => {
    const offset = advance;
    advance += glyph.width + TRACKING;
    const turn = ([x, y]: Point): Point => [(COLUMNS * CELL_WIDTH) / 2 + (middle - y) * UNIT, (offset + x) * UNIT];
    return glyph.strokes.flatMap((stroke) => segmentsOf(stroke.map(turn)));
  });
  return paint(rows, segments, WEIGHT * UNIT, colors);
}

export function closeArt(colors: RailArtColors): RailArt {
  const [x, y] = [(COLUMNS * CELL_WIDTH) / 2, CELL_HEIGHT / 2];
  const arms: readonly Segment[] = [
    [[x - CROSS_REACH, y - CROSS_REACH], [x + CROSS_REACH, y + CROSS_REACH]],
    [[x + CROSS_REACH, y - CROSS_REACH], [x - CROSS_REACH, y + CROSS_REACH]],
  ];
  return paint(1, arms, CROSS_WEIGHT, colors);
}
