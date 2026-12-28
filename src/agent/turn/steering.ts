export interface SteerEntry {
  readonly id: number;
  readonly text: string;
  readonly displayPrompt?: string | null | undefined;
}

export interface SteerBatch {
  readonly entries: readonly SteerEntry[];
  keepQueued(id: number): void;
  settle(): void;
  release(): void;
}

export interface SteerInbox {
  pending(): boolean;
  claim(): SteerBatch | undefined;
  subscribe(listener: () => void): () => void;
}

export async function waitUntilSteered<T>(
  steering: SteerInbox | undefined,
  signal: AbortSignal | undefined,
  wait: (signal: AbortSignal) => Promise<T>,
): Promise<{ interrupted: true } | { interrupted: false; value: T }> {
  signal?.throwIfAborted();
  if (!steering && signal) {
    const value = await wait(signal);
    signal.throwIfAborted();
    return { interrupted: false, value };
  }
  const wake = new AbortController();
  const unsubscribe = steering?.subscribe(() => { if (steering.pending()) wake.abort(); });
  try {
    if (steering?.pending()) return { interrupted: true };
    const value = await wait(signal ? AbortSignal.any([signal, wake.signal]) : wake.signal);
    signal?.throwIfAborted();
    return wake.signal.aborted ? { interrupted: true } : { interrupted: false, value };
  } catch (error) {
    signal?.throwIfAborted();
    if (!wake.signal.aborted) throw error;
    return { interrupted: true };
  } finally {
    unsubscribe?.();
  }
}
