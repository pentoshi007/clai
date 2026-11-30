export interface OverlaySize {
  readonly width: number;
  readonly height: number;
  readonly marginX: number;
  readonly marginTop: number;
}

export function overlaySize(columns: number, rows: number): OverlaySize {
  const width = Math.max(1, Math.floor(columns));
  const height = Math.max(1, Math.floor(rows));
  const marginX = width >= 16 ? 1 : 0;
  const marginTop = height >= 10 ? 1 : 0;
  return { width: width - marginX * 2, height: height - marginTop, marginX, marginTop };
}
