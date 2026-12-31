import type { SessionController } from "../../app/controllers/session-controller.js";
import type { PlanTask, SessionPlan } from "../../store/plan.js";
import { findingDetails, findingTitle, type Findings } from "../../store/finding-record.js";
import { loadFindings, onFindingsSaved } from "../../store/findings.js";
import type { AppServices } from "../bootstrap/composition-root.js";

export interface FindingsPane {
  readonly findings: true;
  readonly sessionId: string;
  readonly tasks: PlanTask[];
  readonly emptyText: string;
}

export type PaneDocument = SessionPlan | FindingsPane;

export function findingsPane(board: Findings, emptyText = "No confirmed findings yet"): FindingsPane {
  return {
    findings: true, sessionId: board.sessionId, emptyText,
    tasks: board.entries.map(entry => ({
      id: entry.id, title: findingTitle(entry), state: "pending", note: findingDetails(entry),
    })),
  };
}

export function findingsDetail(pane: FindingsPane): string {
  const rows = pane.tasks.map((task, index) => `## ${index + 1}. ${task.title}\n\n${task.note}`);
  return rows.join("\n\n") || pane.emptyText;
}

export function paneDocument(services: AppServices): PaneDocument | undefined {
  if (services.session.identity !== "hacker") return services.plan.current();
  if (services.agents.viewingSubagent) return undefined;
  return services.findings.current();
}

export class FindingsController {
  private sessionId: string | undefined;
  private document: FindingsPane | undefined;
  private generation = 0;
  private readonly listeners = new Set<(show: boolean) => void>();
  private readonly unsubscribe: readonly (() => void)[];

  constructor(private readonly session: SessionController) {
    this.unsubscribe = [
      session.subscribe(() => this.sync()),
      onFindingsSaved((board, memoryOnly) => {
        if (memoryOnly === !session.isPromptHistoryEnabled()) this.saved(board);
      }),
    ];
    this.sync();
  }

  current(): FindingsPane | undefined {
    return this.document;
  }

  subscribe(listener: (show: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private sync(): void {
    const id = this.session.identity === "hacker" ? this.session.sessionId : undefined;
    if (id === this.sessionId) return;
    this.sessionId = id;
    this.generation++;
    this.document = undefined;
    this.notify(false);
    if (id) void this.refresh();
  }

  private async loadBoard(sessionId: string): Promise<{ board?: Findings; unavailable: boolean }> {
    try {
      return { board: await loadFindings(sessionId, !this.session.isPromptHistoryEnabled()), unavailable: false };
    } catch {
      return { unavailable: true };
    }
  }

  private notifyEmpty(unavailable: boolean): void {
    const level = unavailable ? "warn" : "info";
    const text = unavailable ? "Findings unavailable · check storage" : "No confirmed findings yet";
    this.session.notice(level, text);
  }

  async refresh(show = false): Promise<FindingsPane | undefined> {
    const sessionId = this.sessionId;
    if (!sessionId) return undefined;
    const generation = ++this.generation;
    const { board, unavailable } = await this.loadBoard(sessionId);
    if (generation !== this.generation) return this.document;
    this.document = board?.entries.length ? findingsPane(board) : undefined;
    if (show && !this.document) this.notifyEmpty(unavailable);
    this.notify(show && this.document !== undefined);
    return this.document;
  }

  private saved(board: Findings): void {
    if (board.sessionId !== this.sessionId) return;
    this.generation++;
    this.document = board.entries.length ? findingsPane(board) : undefined;
    this.notify(false);
  }

  private notify(show: boolean): void {
    for (const listener of this.listeners) listener(show);
  }

  dispose(): void {
    this.generation++;
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.listeners.clear();
  }
}
