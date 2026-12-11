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
