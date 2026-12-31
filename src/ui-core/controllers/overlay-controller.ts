
import type { FocusController, OverlayContext } from "./focus-controller.js";
import { pickerOptionText, type PickerOption } from "../rendering/picker-filter.js";
import type { ArtifactPagerSource } from "../rendering/artifact-pager-source.js";
import type { PagerBodyRegions } from "../rendering/pager-regions.js";
import type { OperationReview } from "../../app/operation-review.js";
import type { PromptOrigin } from "../../app/ports/prompt-origin.js";
import type { QuestionAnswer, QuestionRequest } from "../../app/ports/question-port.js";
import type { ScopeTargetLists } from "../../store/scope.js";

export type ConfirmKind = "tool" | "pentest" | "reset" | "continue" | "plan" | "switch" | "mcp-oauth" | "install";

export type PlanConfirmResult = "implement" | "discard" | "suggest" | "dismiss";

export interface ConfirmRequest extends PromptOrigin {
  readonly kind: ConfirmKind;
  readonly prompt: string;
  readonly reason?: string | undefined;
  readonly review?: OperationReview | undefined;
  readonly viewPath?: string | undefined;
}

export interface PickerRowAction {
  readonly chord: string;
  readonly hint: string;
}

export interface PickerRequest {
  readonly title: string;
  readonly options: readonly PickerOption[];
  readonly rowAction?: PickerRowAction | undefined;
  readonly searchDescription?: boolean | undefined;
  readonly preserveSelection?: boolean | undefined;
  readonly twoLine?: boolean | undefined;
  readonly descriptionLines?: number | undefined;
  readonly historyStyle?: boolean | undefined;
  readonly selectLabel?: string | undefined;
  readonly adjustment?: { readonly hint: string } | undefined;
}

export interface PickerPosition {
  readonly query: string;
  readonly value: string;
}

export interface SecretAction {
  readonly chord: string;
  readonly hint: string;
  readonly run: () => void;
}

export interface SecretRequestView extends PromptOrigin {
  readonly title: string;
  readonly prompt: string;
  readonly actions?: readonly SecretAction[] | undefined;
  readonly review?: OperationReview | undefined;
  readonly reveal?: boolean | undefined;
  readonly initialValue?: string | undefined;
}

export interface ScopeEditorRequest {
  readonly initialTargets: readonly string[];
  readonly initialExcludedTargets?: readonly string[] | undefined;
}

export interface TextEditorRequest {
  readonly title: string;
  readonly prompt: string;
  readonly initialValue?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly submitLabel?: string | undefined;
  readonly preserveTabs?: boolean | undefined;
}

export interface KeysEditorSlotView {
  readonly id: string;
  readonly masked: string;
  readonly disabled?: boolean | undefined;
}

export interface KeysEditorRequest {
  readonly provider: string;
  readonly initialKeys: readonly KeysEditorSlotView[];
  readonly activeIndex?: number | undefined;
  readonly itemLabel?: string | undefined;
  readonly heading?: string | undefined;
  readonly addViaPicker?: boolean | undefined;
  readonly maxRows?: number | undefined;
  readonly refreshable?: boolean | undefined;
}

/**
 * Save rows: empty `value` + `slotId` keeps the stored secret; non-empty value
 * is a new/replacement plaintext key. Reset clears all keys for the provider.
 */
export type KeysEditorAnswer =
  | { readonly action: "save"; readonly rows: readonly { slotId?: string; value: string; disabled?: boolean }[]; readonly activeIndex?: number | undefined }
  | { readonly action: "reset" }
  | { readonly action: "refresh"; readonly slotId: string; readonly rows?: readonly { slotId?: string; value: string; disabled?: boolean }[] | undefined; readonly activeIndex?: number | undefined }
  | { readonly action: "pick"; readonly rows: readonly { slotId?: string; value: string; disabled?: boolean }[]; readonly activeIndex?: number | undefined };

export interface PromptActionsRequest {
  readonly prompt: string;
  readonly onResend: () => void;
}

export type OverlayState =
  | { readonly kind: "none" }
  | {
      readonly kind: "picker";
      readonly id: number;
      readonly request: PickerRequest;
      readonly position?: PickerPosition | undefined;
      readonly onSelect: (value: string) => void;
      readonly onRowAction?: ((value: string) => void) | undefined;
      readonly onAdjust?: ((value: string, direction: -1 | 1) => void) | undefined;
    }
  | {
      readonly kind: "confirm";
      readonly request: ConfirmRequest;
      readonly resolve: (ok: boolean | PlanConfirmResult) => void;
      readonly onViewPlan?: (() => void) | undefined;
      readonly onViewFile?: (() => void) | undefined;
      readonly planResolve?: ((result: PlanConfirmResult) => void) | undefined;
    }
  | { readonly kind: "secret"; readonly id: number; readonly request: SecretRequestView; readonly resolve: (value: string | undefined) => void }
  | {
      readonly kind: "question";
      readonly id: number;
      readonly request: QuestionRequest;
      readonly resolve: (answers: readonly QuestionAnswer[] | undefined) => void;
    }
  | {
      readonly kind: "text-editor";
      readonly request: TextEditorRequest;
      readonly resolve: (value: string | undefined) => void;
    }
  | {
      readonly kind: "scope-editor";
      readonly request: ScopeEditorRequest;
      readonly resolve: (targets: ScopeTargetLists | undefined) => void;
    }
  | {
      readonly kind: "keys-editor";
      readonly request: KeysEditorRequest;
      readonly resolve: (answer: KeysEditorAnswer | undefined) => void;
    }
  | { readonly kind: "prompt-actions"; readonly request: PromptActionsRequest }
  | {
      readonly kind: "pager";
      readonly title: string;
      readonly body: string;
      readonly source?: ArtifactPagerSource | undefined;
      readonly highlightPath?: string | undefined;
      readonly markdown?: "auto" | "force" | "plain" | undefined;
      readonly regions?: PagerBodyRegions | undefined;
    }
  | { readonly kind: "jobs" };

export type OverlayListener = () => void;

const NONE: OverlayState = { kind: "none" };

export class OverlayController {
  private state: OverlayState = NONE;
  private dialogId = 0;
  private disposed = false;
  private readonly prompts = new Set<() => void>();
  private suspended: OverlayState | undefined;
  private readonly listeners = new Set<OverlayListener>();
  private closeFocus: (() => void) | undefined;

  constructor(private readonly focus: FocusController) {}

  getState(): OverlayState {
    return this.state;
  }

  isOpen(): boolean {
    return this.state.kind !== "none";
  }

  subscribe(listener: OverlayListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  openPicker(
    request: PickerRequest,
    onSelect: (value: string) => void,
    onRowAction?: (value: string) => void,
    onAdjust?: (value: string, direction: -1 | 1) => void,
  ): boolean {
    return this.open(
      {
        kind: "picker",
        id: ++this.dialogId,
        request,
        onSelect,
        ...(onRowAction ? { onRowAction } : {}),
        ...(onAdjust ? { onAdjust } : {}),
      },
      "picker",
    );
  }

  activePicker(): Extract<OverlayState, { kind: "picker" }> | undefined {
    if (this.state.kind === "picker") return this.state;
    if (this.suspended?.kind === "picker") return this.suspended;
    return undefined;
  }

  replacePickerOptions(options: readonly PickerOption[], title?: string): void {
    const picker = this.activePicker();
    if (!picker) return;
    const next = { ...picker, request: { ...picker.request, options, ...(title !== undefined ? { title } : {}) } };
    if (picker !== this.state) {
      this.suspended = next;
      return;
    }
    this.state = next;
    this.notify();
  }

  viewPickerText(position: PickerPosition): boolean {
    if (this.state.kind !== "picker") return false;
    const option = this.state.request.options.find(({ value }) => value === position.value);
    const text = pickerOptionText(option);
    if (!option || !text) return false;
    this.state = { ...this.state, position };
    return this.openPager(option.label, text, undefined, undefined, "plain");
  }

  replacePagerBody(body: string): void {
    if (this.state.kind !== "pager") return;
    this.state = { ...this.state, body, regions: undefined };
    this.notify();
  }

  private stackable(): boolean {
    return !this.suspended && ["confirm", "secret", "jobs", "picker"].includes(this.state.kind);
  }

  canOpenPager(): boolean {
    return this.state.kind === "none" || this.stackable();
  }

  openPager(
    title: string,
    body: string,
    source?: ArtifactPagerSource,
    highlightPath?: string,
    markdown?: "auto" | "force" | "plain",
    regions?: PagerBodyRegions,
  ): boolean {
    const pager = {
      kind: "pager" as const,
      title,
      body,
      ...(source ? { source } : {}),
      ...(highlightPath ? { highlightPath } : {}),
      ...(markdown ? { markdown } : {}),
      ...(regions ? { regions } : {}),
    };
    const opened =
      this.stackable()
        ? this.suspendUnder(pager, "pager")
        : this.open(pager, "pager");
    if (!opened) source?.dispose();
    return opened;
  }

  openOperationReview(): boolean {
    const request =
      this.state.kind === "confirm" || this.state.kind === "secret"
        ? this.state.request
        : undefined;
    if (!request?.review) return false;
    return this.openPager(request.review.title, request.review.body, undefined, undefined, "plain");
  }

  openJobs(): boolean {
    return this.open({ kind: "jobs" }, "jobs");
  }

  openPromptActions(request: PromptActionsRequest): boolean {
    return this.open({ kind: "prompt-actions", request }, "modal");
  }

  openConfirm(
    request: ConfirmRequest,
    onViewPlan?: () => void,
    onViewFile?: () => void,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const opened = this.open(
        {
          kind: "confirm",
          request,
          resolve: (ok) => resolve(ok === true || ok === "implement"),
          ...(onViewPlan ? { onViewPlan } : {}),
          ...(onViewFile ? { onViewFile } : {}),
        },
        "modal",
      );
      if (!opened) resolve(false);
    });
  }

  openPlanConfirm(
    request: ConfirmRequest,
    onViewPlan?: () => void,
  ): Promise<PlanConfirmResult> {
    return new Promise((resolve) => {
      const planResolve = (result: PlanConfirmResult): void => resolve(result);
      const opened = this.open(
        {
          kind: "confirm",
          request: { ...request, kind: "plan" },
          resolve: (ok) => {
            if (ok === true) resolve("implement");
            else if (ok === false) resolve("discard");
            else resolve(ok);
          },
          onViewPlan,
          planResolve,
        },
        "modal",
      );
      if (!opened) resolve("dismiss");
    });
  }

  hasAgentPrompt(): boolean {
    return this.state.kind === "question" || !!this.activeSecret() || !!this.activeConfirm()?.request.requester;
  }

  queuePrompt<T>(request: QuestionRequest | SecretRequestView | ConfirmRequest, open: () => Promise<T | undefined>): Promise<T | undefined> {
    const { signal } = request;
    if (this.disposed || signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (this.prompts.delete(start)) return resolve(undefined);
        if (this.state.kind === "question" && this.state.request === request) return this.answerQuestions(undefined);
        if (this.activeSecret()?.request === request) return this.answerSecret(undefined);
        if (this.activeConfirm()?.request === request) this.answerConfirm(false);
      };
      const start = async () => {
        this.prompts.delete(start);
        try {
          resolve(this.disposed ? undefined : await open());
        } catch (error) {
          reject(error);
        } finally {
          signal?.removeEventListener("abort", abort);
          this.nextPrompt();
        }
      };
      this.prompts.add(start);
      signal?.addEventListener("abort", abort, { once: true });
      this.nextPrompt();
    });
  }

  private nextPrompt(): void {
    if (!this.disposed && !this.isOpen()) this.prompts.values().next().value?.();
  }

  openSecret(request: SecretRequestView): Promise<string | undefined> {
    return new Promise((resolve) => {
      const opened = this.open({ kind: "secret", id: ++this.dialogId, request, resolve }, "secret");
      if (!opened) resolve(undefined);
    });
  }

  openQuestions(request: QuestionRequest): Promise<readonly QuestionAnswer[] | undefined> {
    return new Promise((resolve) => {
      const opened = this.open({ kind: "question", id: ++this.dialogId, request, resolve }, "modal");
      if (!opened) resolve(undefined);
    });
  }

  answerQuestions(answers: readonly QuestionAnswer[] | undefined, request?: QuestionRequest): void {
    if (this.state.kind !== "question" || (request && this.state.request !== request)) return;
    const { resolve } = this.state;
    this.state = { ...this.state, resolve: () => undefined };
    this.forceClose();
    resolve(answers);
  }

  openTextEditor(request: TextEditorRequest): Promise<string | undefined> {
    return new Promise((resolve) => {
      const opened = this.open({ kind: "text-editor", request, resolve }, "modal");
      if (!opened) resolve(undefined);
    });
  }

  answerTextEditor(value: string | undefined): void {
    if (this.state.kind !== "text-editor") return;
    const { resolve } = this.state;
    this.state = { kind: "text-editor", request: this.state.request, resolve: () => undefined };
    this.forceClose();
    resolve(value);
  }

  openScopeEditor(request: ScopeEditorRequest): Promise<ScopeTargetLists | undefined> {
    return new Promise((resolve) => {
      const opened = this.open(
        { kind: "scope-editor", request, resolve },
        "modal",
      );
      if (!opened) resolve(undefined);
    });
  }

  answerScope(targets: ScopeTargetLists | undefined): void {
    if (this.state.kind !== "scope-editor") return;
    const { resolve } = this.state;
    this.forceClose();
    resolve(targets);
  }

  openKeysEditor(request: KeysEditorRequest): Promise<KeysEditorAnswer | undefined> {
    return new Promise((resolve) => {
      const opened = this.open(
        { kind: "keys-editor", request, resolve },
        "modal",
      );
      if (!opened) resolve(undefined);
    });
  }

  answerKeys(answer: KeysEditorAnswer | undefined): void {
    if (this.state.kind !== "keys-editor") return;
    const { resolve } = this.state;
    this.forceClose();
    resolve(answer);
  }

  answerConfirm(ok: boolean): void {
    const confirm = this.activeConfirm();
    if (!confirm) return;
    if (confirm.request.kind === "plan" && confirm.planResolve) {
      this.answerPlanConfirm(ok ? "implement" : "discard");
      return;
    }
    const { resolve } = confirm;
    this.suspended = undefined;
    this.forceClose();
    resolve(ok);
  }

  answerPlanConfirm(result: PlanConfirmResult): void {
    const confirm = this.activeConfirm();
    if (!confirm || confirm.request.kind !== "plan") return;
    const planResolve = confirm.planResolve;
    const { resolve } = confirm;
    this.suspended = undefined;
    this.forceClose();
    if (planResolve) planResolve(result);
    else resolve(result === "implement");
  }

  answerSecret(value: string | undefined, request?: SecretRequestView): void {
    const secret = this.activeSecret();
    if (!secret || (request && secret.request !== request)) return;
    const { resolve } = secret;
    this.suspended = undefined;
    this.forceClose();
    resolve(value);
  }

  cancelBlockingPrompt(): boolean {
    if (this.activeSecret()) {
      this.answerSecret(undefined);
      return true;
    }
    const confirm = this.activeConfirm();
    if (confirm) {
      if (confirm.request.kind === "plan" && confirm.planResolve) {
        this.answerPlanConfirm("dismiss");
      } else {
        this.answerConfirm(false);
      }
      return true;
    }
    if (this.state.kind === "scope-editor") {
      this.answerScope(undefined);
      return true;
    }
    if (this.state.kind === "question") {
      this.answerQuestions(undefined);
      return true;
    }
    if (this.state.kind === "keys-editor") {
      this.answerKeys(undefined);
      return true;
    }
    if (this.state.kind === "text-editor") {
      this.answerTextEditor(undefined);
      return true;
    }
    return false;
  }

  selectPicker(value: string): void {
    if (this.state.kind !== "picker") return;
    this.state.onSelect(value);
  }

  actOnPickerRow(value: string): void {
    if (this.state.kind !== "picker") return;
    this.state.onRowAction?.(value);
  }

  adjustPicker(value: string, direction: -1 | 1): void {
    if (this.state.kind !== "picker" || !this.state.request.adjustment) return;
    this.state.onAdjust?.(value, direction);
  }

  close(): void {
    if (this.state.kind === "none") return;
    if (this.suspended) {
      this.restoreSuspended();
      return;
    }
    if (this.state.kind === "secret") return this.answerSecret(undefined);
    if (this.state.kind === "confirm" && this.state.request.requester) return this.answerConfirm(false);
    this.forceClose();
  }

  dispose(): void {
    this.disposed = true;
    for (const settle of this.prompts) settle();
    if (!this.cancelBlockingPrompt()) this.forceClose();
    this.listeners.clear();
  }

  private activeConfirm(): Extract<OverlayState, { kind: "confirm" }> | undefined {
    if (this.state.kind === "confirm") return this.state;
    if (this.suspended?.kind === "confirm") return this.suspended;
    return undefined;
  }

  private activeSecret(): Extract<OverlayState, { kind: "secret" }> | undefined {
    if (this.state.kind === "secret") return this.state;
    if (this.suspended?.kind === "secret") return this.suspended;
    return undefined;
  }

  private open(next: OverlayState, context: OverlayContext): boolean {
    if (this.state.kind !== "none" || this.suspended) return false;
    try {
      this.closeFocus = this.focus.pushOverlay(context);
    } catch {
      return false;
    }
    this.state = next;
    this.notify();
    return true;
  }

  private suspendUnder(next: OverlayState, context: OverlayContext): boolean {
    this.suspended = this.state;
    this.closeFocus?.();
    try {
      this.closeFocus = this.focus.pushOverlay(context);
    } catch {
      this.suspended = undefined;
      try {
        this.closeFocus = this.focus.pushOverlay("modal");
      } catch {
        this.closeFocus = undefined;
      }
      return false;
    }
    this.state = next;
    this.notify();
    return true;
  }

  private restoreSuspended(): void {
    if (this.state.kind === "pager") this.state.source?.dispose();
    const previous = this.suspended;
    this.suspended = undefined;
    this.closeFocus?.();
    this.closeFocus = undefined;
    if (!previous || previous.kind === "none") {
      this.state = NONE;
      this.notify();
      return;
    }
    const context: OverlayContext =
      previous.kind === "confirm"
        ? "modal"
        : previous.kind === "secret"
          ? "secret"
          : previous.kind === "picker"
            ? "picker"
            : previous.kind === "jobs"
              ? "jobs"
              : previous.kind === "prompt-actions"
                ? "modal"
              : "pager";
    try {
      this.closeFocus = this.focus.pushOverlay(context);
      this.state = previous;
    } catch {
      this.state = NONE;
      if (previous.kind === "confirm") {
        if (previous.request.kind === "plan" && previous.planResolve) {
          previous.planResolve("dismiss");
        } else {
          previous.resolve(false);
        }
      } else if (previous.kind === "secret") previous.resolve(undefined);
      else if (previous.kind === "text-editor") previous.resolve(undefined);
    }
    this.notify();
  }

  private forceClose(): void {
    if (this.state.kind === "pager") this.state.source?.dispose();
    const pending =
      this.state.kind === "text-editor" || this.state.kind === "question"
        ? this.state.resolve
        : undefined;
    this.state = NONE;
    this.closeFocus?.();
    this.closeFocus = undefined;
    pending?.(undefined);
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
    if (this.prompts.size && !this.isOpen()) queueMicrotask(() => this.nextPrompt());
  }
}
