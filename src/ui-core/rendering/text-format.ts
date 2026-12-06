export function truncateMiddle(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (text.length <= maxWidth) return text;
  if (maxWidth <= 1) return "…";
  const keep = maxWidth - 1;
  const head = Math.ceil(keep * 0.6);
  const tail = Math.floor(keep * 0.4);
  return `${text.slice(0, head)}…${text.slice(Math.max(0, text.length - tail))}`;
}

export function forEachWrappedLine(
  text: string,
  width: number,
  visit: (start: number, end: number) => void,
): void {
  const columns = Math.max(1, Math.floor(width));
  let start = 0;
  do {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    while (start + columns < end) {
      const space = text.slice(start, start + columns).lastIndexOf(" ");
      const next = start + (space > 0 ? space + 1 : columns);
      visit(start, next);
      start = next;
    }
    visit(start, end);
    start = end + 1;
  } while (start <= text.length);
}

export function wrapPlainString(
  text: string,
  width: number,
): { lineText: string; startIdx: number; endIdx: number }[] {
  const lines: { lineText: string; startIdx: number; endIdx: number }[] = [];
  forEachWrappedLine(text, width, (startIdx, endIdx) => {
    lines.push({ lineText: text.slice(startIdx, endIdx), startIdx, endIdx });
  });
  return lines;
}

export function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const diffMs = Date.now() - then;
  if (diffMs < 0) return "just now";
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mon = Math.floor(day / 30);
  if (mon < 12) return `${mon}mo ago`;
  return `${Math.floor(mon / 12)}y ago`;
}

export function shortCwd(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return base || trimmed;
}
