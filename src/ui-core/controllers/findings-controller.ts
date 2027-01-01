import type { SessionController } from "../../app/controllers/session-controller.js";
import type { SessionPlan } from "../../store/plan.js";
import type { Findings } from "../../store/finding-record.js";
import { loadFindings, onFindingsSaved } from "../../store/findings.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import { findingsPane, type FindingsPane } from "../rendering/findings-view.js";

export { findingsPane, findingsDetail, findingsPanelTitle, type FindingsPane } from "../rendering/findings-view.js";
export type PaneDocument = SessionPlan | FindingsPane;
export function paneDocument(services: AppServices): PaneDocument | undefined {
  if (services.session.identity !== "hacker") return services.plan.current();
  if (services.agents.viewingSubagent) return undefined;
  return services.findings.current();
}

export class FindingsController {
  private sessionId: string | undefined;
  private reviewed: SessionController["subagents"]["reviewedFindings"] | undefined;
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
    const reviewed = id ? this.session.subagents.reviewedFindings : undefined;
    const changed = this.reviewed !== reviewed;
    this.reviewed = reviewed;
    if (id === this.sessionId) {
      if (changed && id) void this.refresh();
      return;
    }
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

  private present(board: Findings): FindingsPane | undefined {
    const workType = this.session.subagents.orchestrationState()?.engagementType;
    const pane = findingsPane(board, this.reviewed, workType);
    return pane.tasks.length ? pane : undefined;
  }

  private notifyEmpty(unavailable: boolean): void {
    const level = unavailable ? "warn" : "info";
    const text = unavailable ? "Findings unavailable · check storage" : "No findings yet";
    this.session.notice(level, text);
  }

  async refresh(show = false): Promise<FindingsPane | undefined> {
    const sessionId = this.sessionId;
    if (!sessionId) return undefined;
    const generation = ++this.generation;
    const { board, unavailable } = await this.loadBoard(sessionId);
    if (generation !== this.generation) return this.document;
    this.document = this.present(board ?? { sessionId, revision: 0, entries: [] });
    if (show && (unavailable || !this.document)) this.notifyEmpty(unavailable);
    this.notify(show && this.document !== undefined);
    return this.document;
  }

  private saved(board: Findings): void {
    if (board.sessionId !== this.sessionId) return;
    this.generation++;
    this.document = this.present(board);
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
