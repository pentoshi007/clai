import { useEffect, useState } from "react";
import { useStdout } from "ink";
import { DEFAULT_COLUMNS, DEFAULT_ROWS } from "../../ui-core/bootstrap/capabilities.js";
import { measureTerminal, type TerminalDimensions, type TerminalSize } from "../../ui-core/layout/terminal-size.js";

export const RESIZE_DEBOUNCE_MS = 80;

export type { TerminalSize };

interface SizeSource extends TerminalDimensions {
  on(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
}

export function readTerminalSize(source: SizeSource | undefined): TerminalSize {
  return measureTerminal(source, { columns: DEFAULT_COLUMNS, rows: DEFAULT_ROWS });
}

export function useTerminalSize(debounceMs = RESIZE_DEBOUNCE_MS): TerminalSize {
  const { stdout } = useStdout();
  const source = stdout as unknown as SizeSource | undefined;
  const [size, setSize] = useState(() => readTerminalSize(source));

  useEffect(() => {
    if (!source) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onResize = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        setSize(readTerminalSize(source));
      }, debounceMs);
    };
    source.on("resize", onResize);
    return () => {
      if (timer) clearTimeout(timer);
      source.off("resize", onResize);
    };
  }, [source, debounceMs]);

  return size;
}
