import { graphemeSlice } from "../rendering/text-width.js";

export type ToastLevel = "info" | "success" | "warn" | "error";

export interface ToastItem {
  readonly id: string;
  readonly message: string;
  readonly fullText?: string | undefined;
  readonly level: ToastLevel;
  readonly createdAt: number;
  readonly durationMs: number;
  readonly key?: string | undefined;
  readonly sticky?: boolean | undefined;
}

export interface ShowToastOptions {
  readonly level?: ToastLevel | undefined;
  readonly durationMs?: number | undefined;
  readonly key?: string | undefined;
  readonly sticky?: boolean | undefined;
}

export type ToastListener = () => void;

export const DEFAULT_TOAST_DURATION_MS = 5000;
export const TOAST_ENTER_MS = 200;
export const TOAST_EXIT_MS = 200;

const MAX_VISIBLE_TOASTS = 3;
export const MAX_TOAST_MESSAGE_CHARS = 400;
const MAX_MESSAGE_CHARS = MAX_TOAST_MESSAGE_CHARS;

const READING_MS_PER_CHAR = 45;
const MAX_READING_MS = 20_000;
const SHORTEST_MESSAGE_MS = 3000;

export function toastReadingMs(message: string): number {
  return Math.min(MAX_READING_MS, Math.max(DEFAULT_TOAST_DURATION_MS, message.length * READING_MS_PER_CHAR));
}

export function toastFullText(item: ToastItem): string {
  return item.fullText ?? item.message;
}

export function toastTruncated(item: ToastItem): boolean {
  return item.fullText !== undefined && item.fullText.replace(/\s+/g, " ") !== item.message;
}

export function toastTotalLifetimeMs(holdMs: number): number {
  return TOAST_ENTER_MS + Math.max(0, holdMs) + TOAST_EXIT_MS;
}

export class ToastController {
  private items: ToastItem[] = [];
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<ToastListener>();
  private latest: ToastItem | undefined;
  private seq = 0;
  private disposed = false;

  getToasts(): readonly ToastItem[] {
    return this.items;
  }

  find(id?: string): ToastItem | undefined {
    return id === undefined ? this.latest : this.items.find((item) => item.id === id);
  }

  subscribe(listener: ToastListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  show(message: string, options: ShowToastOptions = {}): string {
    if (this.disposed) return "";
    const text = message.replace(/\s+/g, " ").trim();
    if (!text) return "";

    const key =
      typeof options.key === "string" && options.key.trim()
        ? options.key.trim()
        : undefined;

    const durationMs =
      typeof options.durationMs === "number" &&
      Number.isFinite(options.durationMs) &&
      options.durationMs > 0
        ? Math.floor(options.durationMs)
        : toastReadingMs(text);
    const sticky = options.sticky === true;
    const body =
      text.length > MAX_MESSAGE_CHARS
        ? `${graphemeSlice(text, 0, MAX_MESSAGE_CHARS - 1)}…`
        : text;
    const level = options.level ?? "info";
    const original = message.trim();
    const full = original === body ? {} : { fullText: original };

    if (key) {
      const index = this.items.findIndex((existing) => existing.key === key);
      if (index >= 0) {
        const previous = this.items[index] as ToastItem;
        const isStickyRefresh = previous.sticky === true && sticky;
        const item: ToastItem = {
          id: previous.id,
          message: body,
          ...full,
          level,
          createdAt: isStickyRefresh ? previous.createdAt : Date.now(),
          durationMs,
          key,
          ...(sticky ? { sticky: true } : {}),
        };
        const next = [...this.items];
        next.splice(index, 1);
        next.splice(isStickyRefresh ? index : next.length, 0, item);
        this.items = next;
        this.remember(item);
        this.resetTimer(item);
        this.emit();
        return item.id;
      }
    }

    const id = `toast-${++this.seq}`;

    const item: ToastItem = {
      id,
      message: body,
      ...full,
      level,
      createdAt: Date.now(),
      durationMs,
      ...(key ? { key } : {}),
      ...(sticky ? { sticky: true } : {}),
    };

    this.items = [...this.items, item].slice(-MAX_VISIBLE_TOASTS);
    for (const [timerId, timer] of this.timers) {
      if (!this.items.some((t) => t.id === timerId)) {
        clearTimeout(timer);
        this.timers.delete(timerId);
      }
    }

    this.remember(item);
    this.resetTimer(item);
    this.emit();
    return id;
  }

  private remember(item: ToastItem): void {
    if (!item.sticky && item.durationMs >= SHORTEST_MESSAGE_MS) this.latest = item;
  }

  private resetTimer(item: ToastItem): void {
    const existing = this.timers.get(item.id);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(item.id);
    }
    if (item.sticky === true) return;
    const timer = setTimeout(
      () => this.dismiss(item.id),
      toastTotalLifetimeMs(item.durationMs),
    );
    (timer as unknown as { unref?: () => void }).unref?.();
    this.timers.set(item.id, timer);
  }

  info(message: string, options: Omit<ShowToastOptions, "level"> = {}): string {
    return this.show(message, { ...options, level: "info" });
  }

  success(
    message: string,
    options: Omit<ShowToastOptions, "level"> = {},
  ): string {
    return this.show(message, { ...options, level: "success" });
  }

  warn(message: string, options: Omit<ShowToastOptions, "level"> = {}): string {
    return this.show(message, { ...options, level: "warn" });
  }

  error(message: string, options: Omit<ShowToastOptions, "level"> = {}): string {
    return this.show(message, { ...options, level: "error" });
  }

  dismiss(id: string): void {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    const next = this.items.filter((t) => t.id !== id);
    if (next.length === this.items.length) return;
    this.items = next;
    this.emit();
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    if (this.items.length === 0) return;
    this.items = [];
    this.emit();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    this.listeners.clear();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
