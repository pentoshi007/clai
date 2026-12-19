const handlers = new Set<() => boolean>();

export function registerPagerEscape(next: () => boolean): () => void {
  handlers.add(next);
  return () => { handlers.delete(next); };
}

export function consumePagerEscape(): boolean {
  return [...handlers].reverse().some(handle => handle());
}
