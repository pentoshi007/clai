import { AgentEventAdapter } from "../../app/adapters/agent-event-adapter.js";
import { PlanController } from "../../app/controllers/plan-controller.js";
import { asSessionId, asTurnId } from "../../app/events/app-event.js";
import { OutputSpool } from "../../app/events/event-buffer.js";
import { createCountingIdFactory, EventSequencer } from "../../app/events/sequencer.js";
import type { PersistencePort } from "../../app/ports/persistence-port.js";
import type { SubagentManager } from "../../agent/subagents/manager.js";
import { subagentSessionId, type SubagentRun } from "../../agent/subagents/types.js";
import { TranscriptStore } from "../state/transcript-store.js";
import { readSubagentActivityLog, type LoggedSubagentEvent } from "./subagent-activity-log.js";
import { replaySubagentActivity, type ReplayedActivity } from "./subagent-replay.js";

const SPOOL_CHARS_PER_TOOL = 64 * 1024;

const loggedEvents = (run: SubagentRun): readonly LoggedSubagentEvent[] =>
  run.events.map(({ kind, text }) => ({ attempt: run.attempt, kind, text }));

export class SubagentFeed {
  readonly transcript = new TranscriptStore();
  readonly spool = new OutputSpool(SPOOL_CHARS_PER_TOOL);
  readonly plan: PlanController;
  private readonly adapter: AgentEventAdapter;
  private timestamp: number | undefined;
  private attempt = 0;
  private waiting: ReplayedActivity[] | undefined;
  private disposed = false;

  constructor(private readonly manager: SubagentManager, private readonly id: string, persistence: PersistencePort) {
    const sessionId = subagentSessionId({ parentSessionId: manager.parentSessionId, id });
    this.plan = new PlanController(persistence);
    void this.plan.load(sessionId).catch(() => undefined);
    const sequencer = new EventSequencer(asSessionId(sessionId), createCountingIdFactory(`${id}-`), { now: () => this.timestamp ?? Date.now() });
    this.adapter = new AgentEventAdapter(sequencer, this.spool, (event) => {
      this.transcript.dispatch(event);
      this.plan.observe(event);
    });
  }

  receive(activity: ReplayedActivity): void {
    if (this.disposed) return;
    if (this.waiting) this.waiting.push(activity);
    else this.ingest(activity);
  }

  async restore(through: number): Promise<void> {
    const run = through > 0 ? this.manager.get(this.id) : undefined;
    if (!run) return;
    this.waiting = [];
    try {
      const path = this.manager.activityPath(this.id);
      const log = path ? await readSubagentActivityLog(path) : [];
      const lookup = (attempt: number): SubagentRun | undefined => this.manager.get(this.id, attempt);
      for (const activity of replaySubagentActivity(run, log.length ? log : loggedEvents(run), through, lookup)) this.ingest(activity);
    } finally {
      const waiting = this.waiting;
      this.waiting = undefined;
      for (const activity of waiting) this.ingest(activity);
    }
  }

  private ingest({ attempt, event, timestamp }: ReplayedActivity): void {
    if (this.disposed) return;
    if (attempt !== this.attempt) {
      this.attempt = attempt;
      this.adapter.setTurn(asTurnId(`${this.id}:${attempt}`));
    }
    this.timestamp = timestamp;
    this.adapter.ingest(event);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.transcript.dispose();
    this.plan.dispose();
    this.spool.clear();
  }
}
