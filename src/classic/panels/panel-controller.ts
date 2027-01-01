import type { BackgroundJob, JobsPort } from "../../app/ports/jobs-port.js";
import type { OverlayState } from "../../ui-core/controllers/overlay-controller.js";
import { confirmKey, confirmRowsWanted } from "./confirm-panel.js";
import { jobsKey, JOBS_INITIAL_STATE } from "./jobs-panel.js";
import { keysInitialState, keysKey } from "./keys-panel.js";
import {
  pagerPaintOptions,
  pagerKey,
  pagerViewModel,
  PAGER_INITIAL_STATE,
  type PagerViewModel,
  resolvePagerMarkdownMode,
} from "./pager-panel.js";
import type { PanelEffect } from "./panel-effect.js";
import { applyPanelEffects, openPanelJobTail } from "./panel-effects.js";
import { scrollFindings, toggleFinding } from "./findings-panel.js";
import { planKey } from "./plan-panel.js";
import { pickerFiltered, pickerInitialState, pickerKey } from "./picker-panel.js";
import {
  promptActionsKey,
  promptLines,
  PROMPT_ACTIONS_INITIAL_STATE,
} from "./prompt-actions-panel.js";
import { EMPTY_SNAPSHOT_BASE } from "./panel-initial-states.js";
import type {
  PanelControllerDeps,
  PanelSnapshot,
} from "./panel-types.js";
import { panelWheelMove } from "./panel-wheel.js";
import { scopeInitialState, scopeKey } from "./scope-panel.js";
import { questionKey, questionRowsWanted } from "./question-panel.js";
import { questionFlowInitialState, questionFlowPaste } from "../../ui-core/question/question-flow.js";
import { secretInitialState, secretKey, secretPaste, secretRowsWanted } from "./secret-panel.js";
import {
  textEditorInitialState,
  textEditorKey,
  textEditorPaste,
} from "./text-editor-panel.js";
import { OVERLAY_MIN_ROWS } from "../chrome/row-budget.js";
import { PagerSourceController } from "./pager-source-controller.js";

export type { PanelControllerDeps, PanelKind, PanelSnapshot } from "./panel-types.js";

export class PanelController {
  private snapshot: PanelSnapshot;
  private readonly listeners = new Set<() => void>();
  private tracked: OverlayState;
  private unsubscribe: (() => void) | undefined;
  private readonly pagerSource: PagerSourceController;

  constructor(private readonly deps: PanelControllerDeps) {
    this.tracked = deps.overlay.getState();
    this.snapshot = {
      ...EMPTY_SNAPSHOT_BASE,
      overlay: this.tracked,
      kind: this.tracked.kind,
      secret: secretInitialState(),
      textEditor: textEditorInitialState(),
    };
    this.pagerSource = new PagerSourceController({
      overlay: deps.overlay,
      clipboard: deps.clipboard,
      rows: deps.rows,
      onToast: deps.onToast,
      snapshot: () => this.snapshot,
      publish: (snapshot) => this.publish(snapshot),
      pagerView: (body, overlay) => this.pagerView(body, overlay),
    });
    this.unsubscribe = deps.overlay.subscribe(() => this.onOverlayChange());
    this.syncOverlay(this.tracked);
  }

  getSnapshot = (): PanelSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  dispose(): void {
    this.pagerSource.dispose();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.listeners.clear();
  }

  isOpen(): boolean {
    return this.snapshot.kind !== "none";
  }

  rowsWanted(): number {
    const snapshot = this.snapshot;
    const columns = this.deps.columns();
    const terminalRows = this.deps.rows();
    const generous = Math.max(OVERLAY_MIN_ROWS, Math.floor(terminalRows * 0.92));
    switch (snapshot.overlay.kind) {
      case "none":
        return 0;
      case "confirm":
        return confirmRowsWanted(snapshot.overlay.request, columns);
      case "secret":
        return Math.min(generous, Math.max(OVERLAY_MIN_ROWS, secretRowsWanted(snapshot.overlay.request, columns)));
      case "question":
        return Math.min(
          generous,
          questionRowsWanted({
            columns,
            request: snapshot.overlay.request,
            state: snapshot.question,
          }),
        );
      case "prompt-actions":
        return Math.min(
          generous,
          promptLines(snapshot.overlay.request.prompt, columns).length + 2,
        );
      default:
        return generous;
    }
  }

  handlePaste(text: string): boolean {
    if (this.snapshot.overlay.kind === "secret") {
      this.publish({ ...this.snapshot, secret: secretPaste(this.snapshot.secret, text) });
      return true;
    }
    if (this.snapshot.overlay.kind === "question") {
      this.publish({
        ...this.snapshot,
        question: questionFlowPaste(this.snapshot.overlay.request, this.snapshot.question, text),
      });
      return true;
    }
    if (this.snapshot.overlay.kind === "text-editor") {
      this.publish({
        ...this.snapshot,
        textEditor: textEditorPaste(this.snapshot.textEditor, text, {
          columns: this.deps.columns(),
          rows: this.deps.rows(),
        }),
      });
      return true;
    }
    return this.handleKey("", text);
  }

  handleEscape(): boolean {
    const { overlay, pager, question } = this.snapshot;
    if (overlay.kind === "question") return question.editing && this.handleKey("escape");
    if (overlay.kind !== "pager" || (!pager.finding && pager.query === "")) return false;
    return this.handleKey("escape");
  }

  scrollFindings(columns: number, height: number, delta: number): void {
    const pane = this.deps.plan();
    if (!pane || !("findings" in pane)) return;
    const plan = scrollFindings(pane, this.snapshot.plan, columns, height, delta);
    if (plan !== this.snapshot.plan) this.publish({ ...this.snapshot, plan });
  }

  toggleFindingAt(index: number): void {
    const pane = this.deps.plan();
    if (!pane || !("findings" in pane)) return;
    const plan = toggleFinding(pane, this.snapshot.plan, index);
    this.publish({ ...this.snapshot, plan });
  }

  handlePlanKey(chord: string, focused: boolean): boolean {
    const plan = this.deps.plan();
    if (!plan) return false;
    const result = planKey({
      state: this.snapshot.plan,
      chord,
      plan,
      rows: this.deps.rows(),
      focused,
    });
    if (!result.handled) return false;
    this.publish({ ...this.snapshot, plan: result.state });
    this.apply(result.effects);
    return true;
  }

  handleKey(chord: string, text?: string): boolean {
    const snapshot = this.snapshot;
    const rows = this.deps.rows();

    switch (snapshot.overlay.kind) {
      case "picker": {
        const result = pickerKey({
          request: snapshot.overlay.request,
          state: snapshot.picker,
          chord,
          text,
          rows,
          columns: this.deps.columns(),
        });
        if (!result.handled) return false;
        this.publish({ ...snapshot, picker: result.state });
        this.apply(result.effects);
        return true;
      }
      case "pager": {
        const view = this.pagerView(snapshot.pagerBody, snapshot.overlay);
        if (this.pagerSource.handleKey(chord, snapshot.overlay, view)) return true;
        const result = pagerKey({
          state: snapshot.pager,
          chord,
          text,
          lines: view.lines,
          searchLines: view.searchLines,
          rows,
          live: snapshot.pagerLive,
          body: snapshot.pagerBody,
        });
        if (!result.handled) return false;
        this.publish({ ...snapshot, pager: result.state });
        this.pagerSource.searchOnKey(
          snapshot.overlay,
          snapshot.pager,
          chord,
          result.state,
          view.searchLines,
        );
        if (result.state.follow && !snapshot.pager.follow) this.pagerSource.follow();
        this.apply(result.effects);
        return true;
      }
      case "jobs": {
        const result = jobsKey({
          state: snapshot.jobs,
          chord,
          jobs: this.jobList(),
          rows,
        });
        if (!result.handled) return false;
        this.publish({ ...snapshot, jobs: result.state });
        this.apply(result.effects);
        return true;
      }
      case "confirm": {
        const result = confirmKey({ request: snapshot.overlay.request, chord });
        this.apply(result.effects);
        return result.handled;
      }
      case "secret": {
        const result = secretKey({
          state: snapshot.secret,
          chord,
          text,
          canReview: Boolean(snapshot.overlay.request.review),
          actions: snapshot.overlay.request.actions,
        });
        this.publish({ ...snapshot, secret: result.state });
        this.apply(result.effects);
        return result.handled;
      }
      case "text-editor": {
        const result = textEditorKey({
          state: snapshot.textEditor,
          chord,
          text,
          columns: this.deps.columns(),
          rows,
        });
        this.publish({ ...snapshot, textEditor: result.state });
        this.apply(result.effects);
        return result.handled;
      }
      case "scope-editor": {
        const result = scopeKey({ state: snapshot.scope, chord, text, rows });
        if (!result.handled) return false;
        this.publish({ ...snapshot, scope: result.state });
        this.apply(result.effects);
        return true;
      }
      case "question": {
        const result = questionKey({ request: snapshot.overlay.request, state: snapshot.question, chord, text });
        if (!result.handled) return false;
        this.publish({ ...snapshot, question: result.state });
        this.apply(result.effects);
        return true;
      }
      case "keys-editor": {
        const result = keysKey({
          state: snapshot.keys,
          request: snapshot.overlay.request,
          chord,
          text,
          rows,
        });
        if (!result.handled) return false;
        this.publish({ ...snapshot, keys: result.state });
        this.apply(result.effects);
        return true;
      }
      case "prompt-actions": {
        const result = promptActionsKey({
          state: snapshot.promptActions,
          chord,
          request: snapshot.overlay.request,
          lineCount: promptLines(snapshot.overlay.request.prompt, this.deps.columns()).length,
          rows,
        });
        if (!result.handled) return false;
        this.publish({ ...snapshot, promptActions: result.state });
        this.apply(result.effects);
        return true;
      }
      default:
        break;
    }

    return false;
  }

  viewPickerText(value: string): void {
    this.apply([{ kind: "picker-view-full", value, query: this.snapshot.picker.query }]);
  }

  handleWheel(direction: 1 | -1, steps = 3): boolean {
    const { overlay, pagerBody } = this.snapshot;
    if (overlay.kind === "pager" && overlay.source) {
      this.pagerSource.prefetch(direction, overlay, this.pagerView(pagerBody, overlay));
    }
    const moved = panelWheelMove(
      this.snapshot,
      {
        rows: this.deps.rows(),
        columns: this.deps.columns(),
        jobs: this.jobList(),
      },
      direction,
      steps,
    );
    if (!moved) return false;
    this.publish({ ...this.snapshot, ...moved.patch });
    this.apply(moved.effects);
    return true;
  }

  private jobList(): readonly BackgroundJob[] {
    const jobs = this.deps.jobs;
    if (!jobs) return [];
    return jobs.recent?.(20) ?? jobs.running();
  }

  private onOverlayChange(): void {
    const next = this.deps.overlay.getState();
    if (next === this.tracked) return;
    this.tracked = next;
    this.syncOverlay(next);
  }

  private syncPicker(state: Extract<OverlayState, { kind: "picker" }>, base: PanelSnapshot): void {
    const previous = this.snapshot.overlay;
    if (state.request.preserveSelection && previous.kind === "picker" && previous.onSelect === state.onSelect) {
      const picker = this.snapshot.picker;
      const selected = pickerFiltered(previous.request, picker.query)[picker.cursor]?.value;
      const options = pickerFiltered(state.request, picker.query);
      const index = options.findIndex((option) => option.value === selected);
      const cursor = index >= 0 ? index : Math.min(picker.cursor, Math.max(0, options.length - 1));
      this.publish({ ...base, picker: { ...picker, cursor } });
      return;
    }
    this.publish({ ...base, picker: pickerInitialState(state.request, state.position) });
    return;
  }

  private syncPager(state: Extract<OverlayState, { kind: "pager" }>, base: PanelSnapshot): void {
    const pagerMarkdown = resolvePagerMarkdownMode(state.body, state.markdown);
    this.publish({
      ...base,
      pager: {
        ...PAGER_INITIAL_STATE,
        format: pagerMarkdown === "force" ? "formatted" : "raw",
        follow: state.source?.isGrowing?.() ?? false,
      },
      pagerBody: state.body,
      pagerMarkdown,
      pagerLive: state.source?.watch !== undefined,
      pagerPageOffset: 0,
    });
    this.pagerSource.activate(state);
  }

  private syncOverlay(state: OverlayState): void {
    this.pagerSource.deactivate();
    if (!this.deps.overlay.hasAgentPrompt()) this.snapshot.secret.buffer.clear();
    const base: PanelSnapshot = {
      ...this.snapshot,
      question: EMPTY_SNAPSHOT_BASE.question,
      overlay: state,
      kind: state.kind,
    };
    if (state.kind === "picker") return this.syncPicker(state, base);
    if (state.kind === "pager") return this.syncPager(state, base);
    this.publish({ ...base, ...this.initialPanelState(state) });
  }

  private initialPanelState(state: OverlayState): Partial<PanelSnapshot> {
    switch (state.kind) {
      case "jobs": return { jobs: JOBS_INITIAL_STATE };
      case "secret": return {
        secret: this.snapshot.overlay.kind === "pager" ? this.snapshot.secret : secretInitialState(state.request.initialValue),
      };
      case "text-editor": return { textEditor: textEditorInitialState(state.request) };
      case "scope-editor": return { scope: scopeInitialState(state.request) };
      case "question": return { question: questionFlowInitialState(state.request) };
      case "keys-editor": return { keys: keysInitialState(state.request) };
      case "prompt-actions": return { promptActions: PROMPT_ACTIONS_INITIAL_STATE };
      default: return {};
    }
  }

  private pagerView(body: string, overlay: OverlayState): PagerViewModel {
    const format = this.snapshot.pager.format;
    const paint = pagerPaintOptions(overlay, undefined, this.snapshot.pagerPageOffset);
    const style = overlay.kind === "pager" ? overlay.source : undefined;
    return pagerViewModel(body, this.deps.columns(), this.deps.rows(), format, false, undefined, paint, style);
  }

  private apply(effects: readonly PanelEffect[]): void {
    applyPanelEffects(effects, {
      deps: this.deps,
      snapshot: this.snapshot,
      openJobTail: (jobId) => openPanelJobTail(this.deps, jobId),
      loadPagerPage: (offset) => this.pagerSource.load(this.snapshot.overlay, offset),
    });
  }

  private publish(snapshot: PanelSnapshot): void {
    const closedQuestion = this.snapshot.kind === "question" && snapshot.overlay.kind !== "question";
    const question = closedQuestion ? questionFlowInitialState({ questions: [] }) : snapshot.question;
    this.snapshot = { ...snapshot, kind: snapshot.overlay.kind, question };
    for (const listener of this.listeners) listener();
  }
}
