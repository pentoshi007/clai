import { ProviderError } from "../../llm/http.js";

export const DEFAULT_PROVIDER_CONCURRENCY = 3;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;

export interface ProviderPacerOptions {
  readonly maxConcurrent?: number | undefined;
  readonly random?: (() => number) | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function isRetryableProviderError(error: unknown): boolean {
  return error instanceof ProviderError && (error.status === 429 || error.status === 503);
}

export class ProviderPacer {
  private readonly active = new Map<string, number>();
  private readonly queues = new Map<string, (() => void)[]>();
  private readonly maxConcurrent: number;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: ProviderPacerOptions = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_PROVIDER_CONCURRENCY);
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? defaultSleep;
  }

  activeCount(provider: string): number {
    return this.active.get(provider) ?? 0;
  }

  queuedCount(provider: string): number {
    return this.queues.get(provider)?.length ?? 0;
  }

  acquire(provider: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const current = this.active.get(provider) ?? 0;
    if (current < this.maxConcurrent) {
      this.active.set(provider, current + 1);
      return Promise.resolve(this.releaser(provider));
    }
    return new Promise((resolve, reject) => {
      const queue = this.queues.get(provider) ?? [];
      this.queues.set(provider, queue);
      const onAbort = (): void => {
        const index = queue.indexOf(grant);
        if (index >= 0) queue.splice(index, 1);
        reject(abortError(signal!));
      };
      const grant = (): void => {
        signal?.removeEventListener("abort", onAbort);
        this.active.set(provider, (this.active.get(provider) ?? 0) + 1);
        resolve(this.releaser(provider));
      };
      queue.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private releaser(provider: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.active.get(provider) ?? 1;
      if (current <= 1) this.active.delete(provider);
      else this.active.set(provider, current - 1);
      const next = this.queues.get(provider)?.shift();
      if (next) next();
    };
  }

  backoffMs(retryAfterSeconds: number | undefined, attempt: number): number {
    if (retryAfterSeconds !== undefined && retryAfterSeconds > 0) {
      return Math.round(retryAfterSeconds * 1000);
    }
    const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt);
    return Math.round(base * (0.5 + this.random() * 0.5));
  }

  async run<T>(provider: string, signal: AbortSignal | undefined, task: () => Promise<T>, maxAttempts = 3, canRetry?: () => boolean): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const release = await this.acquire(provider, signal);
      try {
        return await task();
      } catch (error) {
        if (!isRetryableProviderError(error) || attempt + 1 >= maxAttempts || (canRetry && !canRetry())) throw error;
        const retryAfter = error instanceof ProviderError ? error.retryAfterSeconds : undefined;
        release();
        await this.sleep(this.backoffMs(retryAfter, attempt), signal);
      } finally {
        release();
      }
    }
  }
}

const sharedPacer = new ProviderPacer();

export function sharedProviderPacer(): ProviderPacer {
  return sharedPacer;
}
