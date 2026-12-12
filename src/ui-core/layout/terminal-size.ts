export interface TerminalSize {
  readonly columns: number;
  readonly rows: number;
}

export interface TerminalDimensions {
  getWindowSize?(): [number, number] | undefined;
  readonly columns?: number | undefined;
  readonly rows?: number | undefined;
}

export function measureTerminal(
  source: TerminalDimensions | undefined,
  fallback: TerminalSize = { columns: 0, rows: 0 },
): TerminalSize {
  let size: [number, number] | undefined;
  try {
    size = source?.getWindowSize?.();
  } catch {
    size = undefined;
  }
  if (size && size[0] > 0 && size[1] > 0) return { columns: size[0], rows: size[1] };
  const columns = source?.columns ?? 0;
  const rows = source?.rows ?? 0;
  return {
    columns: columns > 0 ? columns : fallback.columns,
    rows: rows > 0 ? rows : fallback.rows,
  };
}
