import type { SubagentManager } from "../../agent/subagents/manager.js";
import type { PersistencePort } from "../../app/ports/persistence-port.js";
import { SubagentFeed } from "./subagent-feed.js";

interface FeedSession {
  readonly subagents: SubagentManager;
  subscribe(listener: () => void): () => void;
}

type StartListener = (id: string) => void;

export class SubagentFeeds {
  private readonly feeds = new Map<string, SubagentFeed>();
  private readonly startListeners = new Set<StartListener>();
  private readonly unsubscribe: () => void;
  private manager: SubagentManager;
  private stopObserving: () => void;

  constructor(private readonly session: FeedSession, private readonly persistence: PersistencePort) {
    this.manager = session.subagents;
    this.stopObserving = this.observe();
    this.unsubscribe = session.subscribe(() => this.sync());
  }

  get(id: string): SubagentFeed | undefined {
    this.sync();
    const existing = this.feeds.get(id);
    if (existing) return existing;
    const run = this.manager.get(id);
    return run ? this.create(id, run.attempt) : undefined;
  }

  onStart(listener: StartListener): () => void {
    this.startListeners.add(listener);
    return () => { this.startListeners.delete(listener); };
  }

  private observe(): () => void {
    return this.manager.observe((activity) => {
      const { id, attempt, event } = activity;
      (this.feeds.get(id) ?? this.create(id, attempt - 1)).receive(activity);
      if (event.type === "turn-start") for (const listener of this.startListeners) listener(id);
    });
  }

  private create(id: string, through: number): SubagentFeed {
    const feed = new SubagentFeed(this.manager, id, this.persistence);
    this.feeds.set(id, feed);
    void feed.restore(through).catch(() => undefined);
    return feed;
  }

  private sync(): void {
    if (this.session.subagents !== this.manager) {
      this.stopObserving();
      this.manager = this.session.subagents;
      this.clear();
      this.stopObserving = this.observe();
      return;
    }
    for (const [id, feed] of this.feeds) {
      if (this.manager.has(id)) continue;
      this.feeds.delete(id);
      feed.dispose();
    }
  }

  private clear(): void {
    for (const feed of this.feeds.values()) feed.dispose();
    this.feeds.clear();
  }

  dispose(): void {
    this.unsubscribe();
    this.stopObserving();
    this.startListeners.clear();
    this.clear();
  }
}
