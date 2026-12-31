/** @jsxImportSource @opentui/react */
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { countRender } from "../perf/render-counters.js";
import {
  decodePasteBytes,
  type BoxRenderable,
  type KeyEvent,
  type MouseEvent,
  type TextareaRenderable,
} from "@opentui/core";
import { useKeyboard, usePaste, useRenderer } from "@opentui/react";
import { shouldStoreInPromptHistory } from "../../ui-core/composer/input-history.js";
import { sanitizeDisplayText } from "../../ui-core/rendering/sanitize-display.js";
import { renderColumns } from "../../ui-core/rendering/text-width.js";
import { footerMetrics } from "../../ui-core/rendering/footer-metrics.js";
import {
  identitySwitchHintLabel,
  identitySwitcherFits,
  idleLeftSegmentsWidth,
  showIdentitySwitcher,
} from "../../ui-core/rendering/identity-switcher.js";
import type { ContextUsageSnapshot } from "../../llm/token-usage.js";
import { formatAttachmentReference } from "../../ui/mentions.js";
import { getConfig, getProviderModel } from "../../store/config.js";
import type { AppServices } from "../../ui-core/bootstrap/composition-root.js";
import { colorHex, composerBorderToken, type Theme } from "../../ui-core/rendering/theme.js";
import { chordFromKeyEvent, isKeyEventRepeat, isPlainCharacter } from "../input/chord-from-opentui-key.js";
import { backgroundShell } from "../../ui-core/actions/background-shell.js";
import { resolvePlanInteraction } from "../components/plan/plan-interaction.js";
import { PromptHistory, recallPromptHistory } from "../../ui-core/composer/prompt-history.js";
import { bindSavedPromptHistory } from "../../ui-core/composer/saved-prompt-history.js";
import {
  ARROW_BURST_WINDOW_MS,
  resolveArrowIntent,
} from "../../ui-core/composer/arrow-intent.js";
import {
  isLargePaste,
  pastePlaceholderRanges,
  PasteRegistry,
  samePastePlaceholderEntries,
  type PastePlaceholderEntry,
} from "../../ui-core/composer/paste-placeholder.js";
import {
  activateSlashCompletion,
  completionSelection,
  resolveCompletionMenu,
  sameCompletionMenu,
  type CompletionMenu,
} from "../../ui-core/composer/completion.js";
import {
  initialCompletionViewportState,
  reduceCompletionViewport,
  type CompletionViewportAction,
} from "../../ui-core/composer/completion-viewport.js";
import { buildComposerTextareaOverrides } from "./textarea-keybindings.js";
import { composerActionPort } from "../../ui-core/composer/composer-action-port.js";
import { useDraftActions } from "./use-draft-actions.js";
import { createComposerImagePaste } from "./composer-image-paste.js";
import { normalizePasteLineBreaks } from "../../ui-core/input/paste-text.js";
import { notify } from "../../ui-core/notify.js";
import { CompletionMenuView } from "../components/completion/completion-menu.js";
import { ComposerInputBox } from "../components/composer/composer-input-box.js";
import { COMPOSER_CHROME_COLUMNS } from "../../ui-core/composer/composer-gutter.js";
import { composerPlaceholder } from "../../ui-core/composer/composer-placeholder.js";
import { resolveNewlineHint } from "../../ui-core/composer/newline-hint.js";
import { PastePreview } from "../components/composer/paste-chip.js";
import { pasteAtPoint } from "./paste-hit-test.js";
import { expandComposerPaste, retainComposerText } from "./expand-paste.js";
import { composerCharacterOffset, setComposerCharacterOffset } from "./composer-cursor.js";
import { paintDraftMentions } from "./composer-highlight.js";
import { skillNamesSnapshot } from "../../skills/registry.js";
import { useOverlayState } from "../../ui-core/react/use-overlay.js";
import { useSessionState } from "../../ui-core/react/use-session-state.js";
import { clipComposerMeta, composerEffortLabel, formatComposerMeta } from "../../ui-core/composer/composer-meta.js";
import { transcriptScrollPort } from "../components/transcript/transcript-scroll-port.js";
import { submitComposerPrompt } from "../../ui-core/composer/submit-composer-prompt.js";
import {
  countComposerVisualLines,
  resolveComposerTextRows,
} from "../../ui-core/composer/composer-height.js";
import {
  composerDraftOverflows,
  composerOwnsWheel,
  measureComposerLines,
  wheelNotches,
} from "./composer-wheel.js";
import { disableNativeTextareaScroll } from "./disable-native-textarea-scroll.js";

export interface ComposerEditorProps {
  readonly services: AppServices;
  readonly theme: Theme;
  readonly width: number;
  readonly height: number;
  readonly maxSuggestions?: number | undefined;
  readonly menuFloating?: boolean | undefined;
  readonly running?: boolean | undefined;
  readonly inputSuspended?: boolean | undefined;
  readonly hasActivePlan?: boolean | undefined;
  readonly planVisible?: boolean | undefined;
  readonly hasDraft?: boolean | undefined;
  readonly cancelArmed?: boolean | undefined;
  readonly focused: boolean;
  readonly onEscapeCancel?: (() => void) | undefined;
  readonly seedDraft?: { readonly token: number; readonly text: string } | undefined;
  readonly viewId: string;
}
const textareaKeyBindings = buildComposerTextareaOverrides() as never;

const EMPTY_CONTEXT_USAGE: ContextUsageSnapshot = {
  contextTokens: 0,
  contextLimit: 0,
  lastCompletionTokens: 0,
  sessionPromptTokens: 0,
  sessionCompletionTokens: 0,
  exact: true,
};

export const ComposerEditor = memo(function ComposerEditor(props: ComposerEditorProps): ReactNode {
  countRender("ComposerEditor");
  const { services, theme } = props;
  const renderer = useRenderer();
  const editorRef = useRef<TextareaRenderable>(null);
  const boxRef = useRef<BoxRenderable>(null);
  useEffect(() => retainComposerText(editorRef.current), []);
  const promptHistory = useRef(new PromptHistory());
  const recalledText = useRef<string | undefined>(undefined);
  useEffect(() => bindSavedPromptHistory(promptHistory.current, services.session), [services.session]);
  const pasteRegistry = useRef(new PasteRegistry());
  const imagePaste = createComposerImagePaste(services, editorRef, () => {
    syncContentRows();
    refreshMenu();
  }, pasteRegistry.current);
  const arrowBurst = useRef({ count: 0, lastAt: 0 });
  const [menu, setMenu] = useState<CompletionMenu>({ kind: "none" });
  const [completionView, setCompletionView] = useState(
    initialCompletionViewportState,
  );
  const [contentRows, setContentRows] = useState(1);
  const [pasteChips, setPasteChips] = useState<PastePlaceholderEntry[]>([]);
  const [hoveredPaste, setHoveredPaste] = useState<PastePlaceholderEntry>();
  const pasteClick = useRef({ id: 0, at: 0 });
  const menuRef = useRef(menu);
  const completionViewRef = useRef(completionView);
  const acceptedSlashRef = useRef<string | undefined>(undefined);
  const menuKindRef = useRef(menu.kind);
  const selected = completionView.selected;

  function applyCompletionViewport(
    action: CompletionViewportAction,
    source: CompletionMenu = menuRef.current,
  ): void {
    const next = reduceCompletionViewport(
      completionViewRef.current,
      action,
      {
        itemCount: source.kind === "none" ? 0 : source.items.length,
        maxRows: props.maxSuggestions ?? 10,
      },
    );
    completionViewRef.current = next;
    setCompletionView(next);
  }

  useEffect(() => {
    applyCompletionViewport({ type: "reconcile" });
  }, [props.maxSuggestions]);
  const overlay = useOverlayState(services.overlay);
  const session = useSessionState(services.session);
  const cfg = getConfig();
  const activeProvider = session.provider ?? cfg.defaultProvider;
  const activeModel = session.model ?? getProviderModel(activeProvider);
  const metaLabel = formatComposerMeta(
    activeProvider,
    activeModel,
    cfg.permissions,
    composerEffortLabel(activeProvider, activeModel, session.thinking),
  );

  const shouldOwnKeyboard =
    overlay.kind === "none" && props.focused && !props.inputSuspended;
  useEffect(() => {
    if (shouldOwnKeyboard) editorRef.current?.focus();
    else editorRef.current?.blur();
  }, [shouldOwnKeyboard, props.running]);

  useEffect(() => {
    if (shouldOwnKeyboard) return;
    let restore = disableNativeTextareaScroll(editorRef.current);
    const frame = requestAnimationFrame(() => {
      restore();
      restore = disableNativeTextareaScroll(editorRef.current);
    });
    return () => {
      cancelAnimationFrame(frame);
      restore();
    };
  }, [shouldOwnKeyboard]);

  const lastSeedToken = useRef<number | undefined>(undefined);
  const viewedAgent = useRef(props.viewId);

  function replaceDraft(editor: TextareaRenderable, text: string): void {
    pasteRegistry.current.clear();
    editor.setText(pasteRegistry.current.compactAttachments(text));
    editor.gotoBufferEnd();
    resetMenuState();
    queueMicrotask(() => {
      refreshMenu();
      syncContentRows();
    });
  }

  useEffect(() => {
    const previous = viewedAgent.current;
    const editor = editorRef.current;
    if (previous === props.viewId || !editor) return;
    viewedAgent.current = props.viewId;
    replaceDraft(editor, services.agents.swapDraft(previous, props.viewId, pasteRegistry.current.expand(editor.plainText)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the viewed agent is the trigger
  }, [props.viewId]);

  useEffect(() => {
    const seed = props.seedDraft;
    if (
      !seed ||
      seed.token === lastSeedToken.current ||
      props.inputSuspended
    ) {
      return;
    }
    lastSeedToken.current = seed.token;
    const editor = editorRef.current;
    if (!editor) return;
    replaceDraft(editor, seed.text);
    services.focus.focusRegion("composer");
    editor.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seed token is the trigger
  }, [props.seedDraft?.token, props.inputSuspended]);

  function canReceiveInput(): boolean {
    if (props.inputSuspended || services.focus.inputCaptured || services.focus.hasOverlay()) return false;
    if (services.overlay.getState().kind !== "none") return false;
    return overlay.kind === "none" || overlay.kind === "pager" || overlay.kind === "picker" || overlay.kind === "jobs";
  }

  useKeyboard((key) => {
    if (key.defaultPrevented || key.eventType === "release" || !canReceiveInput()) return;
    const chord = chordFromKeyEvent(key);
    if (backgroundShell(services, chord, isKeyEventRepeat(key))) {
      key.preventDefault();
      return;
    }
    if (imagePaste.handleChord(chord, "none", key)) return;
    const context = services.focus.activeContext();
    if (context === "plan" && resolvePlanInteraction(chord)) return;
    if (context === "composer" && shouldOwnKeyboard) {
      focusDraft();
      return;
    }
    typeFromPanel();

    function focusDraft(): void {
      const editor = editorRef.current;
      if (editor && !editor.focused) editor.focus();
      if (chord === "escape" && menuKindRef.current !== "none") {
        key.preventDefault();
        resetMenuState();
      }
    }

    function typeFromPanel(): void {
      if (menuKindRef.current !== "none" && ["up", "down", "tab", "enter", "escape"].includes(chord)) {
        focusComposer();
        handleMenuOrComposerKey(key);
        return;
      }
      if (["up", "down", "pageup", "pagedown", "home", "end"].includes(chord)) return;
      if (key.name === "up" || key.name === "down" || !isPlainCharacter(key)) return;
      key.preventDefault();
      focusComposer();
      editorRef.current?.insertText(key.sequence);
      queueMicrotask(() => {
        refreshMenu();
        syncContentRows();
      });
    }
  });

  usePaste((event) => {
    if (event.defaultPrevented || !canReceiveInput()) return;
    if (!shouldOwnKeyboard || !editorRef.current?.focused) {
      services.focus.focusRegion("composer");
      editorRef.current?.focus();
    }
    const text = sanitizeDisplayText(normalizePasteLineBreaks(decodePasteBytes(event.bytes)));
    if (imagePaste.handlePaste(text, event)) return;
    if (imagePaste.handleDroppedImages(text, event)) return;
    if (!isLargePaste(text)) return;
    event.preventDefault();
    const entry = pasteRegistry.current.register(text);
    editorRef.current?.insertText(entry.token);
    queueMicrotask(syncContentRows);
  });

  function expandPasteChip(id?: number): boolean {
    const editor = editorRef.current;
    if (!editor) return false;
    if (!expandComposerPaste(editor, pasteRegistry.current, renderer.widthMethod, id)) return false;
    setHoveredPaste(undefined);
    focusComposer();
    queueMicrotask(() => {
      syncContentRows();
      refreshMenu();
    });
    return true;
  }

  function hoverPaste(event: MouseEvent): void {
    const entry = pasteAtPoint(editorRef.current, pasteChips, event.x, event.y);
    if (entry) setHoveredPaste((current) => current?.id === entry.id ? current : entry);
  }

  function clickPaste(event: MouseEvent): void {
    focusComposer();
    const entry = pasteAtPoint(editorRef.current, pasteChips, event.x, event.y);
    const now = Date.now();
    if (
      entry &&
      event.button === 0 &&
      pasteClick.current.id === entry.id &&
      now - pasteClick.current.at <= 400
    ) {
      event.preventDefault();
      event.stopPropagation();
      pasteClick.current = { id: 0, at: 0 };
      expandPasteChip(entry.id);
      return;
    }
    pasteClick.current = { id: entry?.id ?? 0, at: now };
  }

  function syncMentions(): void {
    const editor = editorRef.current;
    if (!editor) return;
    const text = editor.plainText;
    const servers = services.mcp.serverNames(true);
    paintDraftMentions({
      editor,
      text,
      widthMethod: renderer.widthMethod,
      skills: skillNamesSnapshot(),
      skillColor: theme.activity,
      servers,
      serverColor: theme.aqua,
      pasteRanges: pastePlaceholderRanges(text, pasteRegistry.current.activeIn(text)),
      pasteColor: theme.aqua,
    });
    services.mcp.applyMentionSelection(text);
  }

  function syncContentRows(): void {
    const editor = editorRef.current;
    if (!editor) {
      setContentRows(1);
      setPasteChips([]);
      return;
    }
    syncMentions();
    const wrapWidth = Math.max(10, props.width - COMPOSER_CHROME_COLUMNS);
    const estimatedRows = countComposerVisualLines(editor.plainText, wrapWidth, props.height);
    const nextRows = measureComposerLines(editor, estimatedRows);
    setContentRows((current) => (current === nextRows ? current : nextRows));
    const nextChips = pasteRegistry.current.activeIn(editor.plainText);
    setPasteChips((current) =>
      samePastePlaceholderEntries(current, nextChips) ? current : nextChips,
    );
    setHoveredPaste((current) =>
      current && nextChips.some((entry) => entry.id === current.id) ? current : undefined,
    );
    composerActionPort.setHasDraft(editor.plainText.trim().length > 0);
  }

  function refreshMenu(): CompletionMenu {
    const editor = editorRef.current;
    if (!editor) return menuRef.current;
    const value = editor.plainText;
    const next = resolveCompletionMenu(
      services.commands,
      value,
      composerCharacterOffset(editor, value),
    );
    if (next.kind !== "slash" || value.slice(next.start, next.end) !== acceptedSlashRef.current) {
      acceptedSlashRef.current = undefined;
    }
    const previous = menuRef.current;
    if (sameCompletionMenu(previous, next)) return previous;
    const exact = next.kind === "slash"
      ? services.commands.resolve(value.slice(next.start, next.end))
      : undefined;
    const selected = exact ? 0 : completionSelection(previous, next, completionViewRef.current.selected);
    applyCompletionViewport({ type: "reconcile", selected }, next);
    if (previous.kind !== next.kind && next.kind !== "none") {
      arrowBurst.current = { count: 0, lastAt: 0 };
    }
    menuRef.current = next;
    menuKindRef.current = next.kind;
    setMenu(next);
    return next;
  }

  function acceptSuggestion(opts?: {
    readonly index?: number;
    readonly drillDir?: boolean;
    readonly attachDir?: boolean;
  }): void {
    const editor = editorRef.current;
    const current = menuRef.current;
    const sel = opts?.index ?? completionViewRef.current.selected;
    if (opts?.index !== undefined) {
      applyCompletionViewport({ type: "select", index: opts.index }, current);
    }
    if (!editor || current.kind === "none") return;
    const value = editor.plainText;
    const cursor = composerCharacterOffset(editor, value);
    let replacement: string;
    let start: number;
    let replacementEnd: number;
    let keepMentionOpen = false;
    if (current.kind === "slash") {
      const item = current.items[sel];
      if (!item) return;
      replacement = `/${item.name} `;
      start = current.start;
      replacementEnd = /^\s*$/.test(value.slice(current.end))
        ? value.length
        : current.end;
    } else {
      const item = current.items[sel];
      if (!item) return;
      start = current.start;
      replacementEnd = cursor;
      if (item.isDir) {
        if (item.value === "") {
          replacement = opts?.attachDir ? `@. ` : `@`;
          keepMentionOpen = !opts?.attachDir;
        } else {
          const dirValue = item.value.endsWith("/")
            ? item.value
            : `${item.value}/`;
          if (opts?.attachDir) {
            replacement = `@${dirValue.replace(/\/$/, "")} `;
            keepMentionOpen = false;
          } else {
            replacement = `@${dirValue}`;
            keepMentionOpen = true;
          }
        }
      } else {
        replacement = `${formatAttachmentReference(item.value)} `;
        keepMentionOpen = false;
      }
    }
    const next = value.slice(0, start) + replacement + value.slice(replacementEnd);
    editor.replaceText(next);
    setComposerCharacterOffset(editor, next, start + replacement.length, renderer.widthMethod);
    acceptedSlashRef.current = current.kind === "slash" ? `/${current.items[sel]!.name}` : undefined;
    applyCompletionViewport({ type: "reset" }, current);
    services.focus.focusRegion("composer");
    editor.focus();
    if (current.kind === "mention" && !keepMentionOpen) {
      menuRef.current = { kind: "none" };
      menuKindRef.current = "none";
      setMenu({ kind: "none" });
    }
    refreshMenu();
    queueMicrotask(syncContentRows);
  }

  function runSlashCompletion(index: number): void {
    const editor = editorRef.current;
    if (!editor) return;
    const previous = menuRef.current;
    const current = refreshMenu();
    const activated = activateSlashCompletion(
      current,
      editor.plainText,
      completionSelection(previous, current, index),
    );
    if (!activated) return;
    editor.replaceText(activated.value);
    setComposerCharacterOffset(editor, activated.value, activated.cursorOffset, renderer.widthMethod);
    menuRef.current = { kind: "none" };
    menuKindRef.current = "none";
    acceptedSlashRef.current = undefined;
    setMenu({ kind: "none" });
    applyCompletionViewport({ type: "reset" }, { kind: "none" });
    services.focus.focusRegion("composer");
    editor.focus();
    syncContentRows();
    void dispatchOrRunTurn(pasteRegistry.current.expand(activated.command));
  }

  function submit(): void {
    const editor = editorRef.current;
    if (!editor) return;
    const current = refreshMenu();
    if (current.kind === "slash") {
      runSlashCompletion(completionViewRef.current.selected);
      return;
    }
    if (current.kind === "mention") {
      const item = current.items[completionViewRef.current.selected];
      if (item?.isDir) {
        acceptSuggestion({ attachDir: true });
        return;
      }
      acceptSuggestion();
      return;
    }
    const expanded = pasteRegistry.current.expand(editor.plainText).trim();
    clearDraftState(editor);
    if (!expanded) return;
    if (shouldStoreInPromptHistory(expanded)) promptHistory.current.push(expanded);
    void dispatchOrRunTurn(expanded);
  }

  async function dispatchOrRunTurn(prompt: string): Promise<void> {
    const trimmed = prompt.trim();
    if (services.commands.looksLikeCommand(trimmed)) {
      const invocation = services.commands.parse(trimmed);
      if (!invocation) {
        const token = trimmed.split(/\s/, 1)[0] ?? trimmed;
        services.session.notice(
          "warn",
          `unknown command: ${token}. Try /help`,
        );
        return;
      }
      const handled = await services.commands.dispatch(invocation);
      if (!handled) {
        services.session.notice(
          "warn",
          `command /${invocation.name} is not available right now`,
        );
      }
      return;
    }
    await submitComposerPrompt(services, prompt);
  }

  function onComposerWheel(event: MouseEvent): void {
    if (props.inputSuspended || !event.scroll || overlay.kind !== "none") return;
    const editor = editorRef.current;
    const visible = resolveComposerTextRows(contentRows, props.height);
    if (shouldOwnKeyboard && editor) {
      const lines = measureComposerLines(editor, contentRows);
      if (composerOwnsWheel(lines) || composerDraftOverflows(lines, visible)) {
        event.stopPropagation();
        return;
      }
    }
    event.preventDefault();
    event.stopPropagation();
    services.focus.focusRegion("transcript");
    editor?.blur();
    transcriptScrollPort.wheel(wheelNotches(event.scroll.direction, event.scroll.delta));
  }

  function handleMenuOrComposerKey(key: KeyEvent): void {
    const editor = editorRef.current;
    if (!editor) return;
    const chord = chordFromKeyEvent(key);
    const current = chord === "tab" || (menuRef.current.kind !== "none" && chord !== "escape")
      ? refreshMenu()
      : menuRef.current;

    if (chord === "ctrl+e" || chord === "alt+e") {
      if (expandPasteChip() || chord === "alt+e") key.preventDefault();
      return;
    }

    if (
      current.kind === "none" &&
      chord === "escape" &&
      (services.session.getState().running ||
        services.session.getState().compacting)
    ) {
      key.preventDefault();
      props.onEscapeCancel?.();
      return;
    }

    if (current.kind !== "none") {
      const itemCount = current.items.length;
      if (chord === "up" && itemCount > 0) {
        const next =
          (completionViewRef.current.selected - 1 + itemCount) % itemCount;
        applyCompletionViewport({ type: "select", index: next }, current);
        key.preventDefault();
        return;
      }
      if (chord === "down" && itemCount > 0) {
        const next = (completionViewRef.current.selected + 1) % itemCount;
        applyCompletionViewport({ type: "select", index: next }, current);
        key.preventDefault();
        return;
      }
      if (chord === "enter" && current.kind === "slash") {
        submit();
        key.preventDefault();
        return;
      }
      if (
        chord === "tab" &&
        current.kind === "slash" &&
        acceptedSlashRef.current
      ) {
        key.preventDefault();
        return;
      }
      if (chord === "tab" || chord === "enter") {
        if (current.kind === "mention") {
          const item = current.items[completionViewRef.current.selected];
          if (item?.isDir) {
            acceptSuggestion(
              chord === "tab" ? { drillDir: true } : { attachDir: true },
            );
          } else {
            acceptSuggestion();
          }
        } else {
          acceptSuggestion();
        }
        key.preventDefault();
        return;
      }
      if (chord === "escape") {
        resetMenuState();
        key.preventDefault();
        return;
      }
    }

    if (chord === "ctrl+j") {
      key.preventDefault();
      services.overlay.openJobs();
      return;
    }
    if (chord === "ctrl+u") {
      if (editor.plainText.length === 0) {
        key.preventDefault();
        transcriptScrollPort.scrollToTop();
        notify(services, "Chat · top · ctrl+U", { key: "scroll", durationMs: 1200 });
      }
      return;
    }
    if (chord === "ctrl+x") {
      key.preventDefault();
      void draftActions.cut();
      return;
    }
    if (chord === "ctrl+q") {
      key.preventDefault();
      if (editor.plainText.length > 0) {
        draftActions.clear(editor);
        notify(services, "Draft cleared · ctrl+Q", { key: "draft", durationMs: 1400 });
      }
      return;
    }
    if (chord === "pageup" || chord === "pagedown") {
      key.preventDefault();
      services.focus.focusRegion("transcript");
      editor.blur();
      const page = 10;
      transcriptScrollPort.scrollBy(chord === "pageup" ? -page : page);
      return;
    }

    if (chord === "up" || chord === "down") {
      const now = Date.now();
      if (now - arrowBurst.current.lastAt <= ARROW_BURST_WINDOW_MS) {
        arrowBurst.current.count += 1;
      } else {
        arrowBurst.current.count = 0;
      }
      arrowBurst.current.lastAt = now;

      const intent = resolveArrowIntent({
        chord,
        plainText: editor.plainText,
        line: editor.logicalCursor.row,
        lineCount: editor.lineCount,
        menuOpen: menuKindRef.current !== "none",
        isBrowsingHistory: promptHistory.current.isBrowsing(),
        burstCount: arrowBurst.current.count,
      });

      if (intent === "scroll-chat") {
        key.preventDefault();
        services.focus.focusRegion("transcript");
        editor.blur();
        transcriptScrollPort.scrollBy(chord === "up" ? -3 : 3);
        return;
      }

      if (intent === "history") {
        const handled = recallPromptHistory(promptHistory.current, chord, editor.plainText,
          (text) => {
            recalledText.current = text;
            editor.setText(text);
            editor.gotoBufferEnd();
            refreshMenu();
            syncContentRows();
          },
          () => notify(services, "could not load saved prompts", { level: "warn" }),
        );
        if (handled) key.preventDefault();
      }
    }
  }

  function onKeyDown(key: KeyEvent): void {
    if (props.inputSuspended) return;
    if (!shouldOwnKeyboard && menuKindRef.current === "none") return;
    if (shouldOwnKeyboard && chordFromKeyEvent(key) === "tab" && refreshMenu().kind === "none" && services.session.toggleFollowUpMode()) {
      key.preventDefault();
      return;
    }
    handleMenuOrComposerKey(key);
  }

  useEffect(() => {
    syncContentRows();
    const frame = requestAnimationFrame(syncContentRows);
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- width-only reflow
  }, [props.width]);

  const inputWidth = Math.max(20, props.width);
  const previewRows = hoveredPaste ? Math.min(4, hoveredPaste.lines + 1, Math.max(0, props.height - 1)) : 0;
  const textRows = resolveComposerTextRows(contentRows, props.height - previewRows);
  const boxHeight = textRows + previewRows + 2;
  const delivery = props.running && !props.inputSuspended ? session.followUpMode : undefined;
  const metaShown = clipComposerMeta(metaLabel, inputWidth, delivery);
  const chromeFg = shouldOwnKeyboard ? colorHex(theme[composerBorderToken(session.mode)]) : theme.muted;
  const contextUsage = session.contextUsage ?? EMPTY_CONTEXT_USAGE;
  const footer = footerMetrics(contextUsage, session.generation, props.width, services.capabilities.unicode);
  const rightMetrics = `${footer.rate ? (footer.context ? `${footer.rate} · ` : footer.rate) : ""}${footer.context ?? ""}`;
  const contextGap = footer.context || footer.rate ? 3 : 0;
  const leftSegmentsWidth = idleLeftSegmentsWidth({
    identity: session.identity,
    width: props.width,
    hasDraft: props.hasDraft === true,
    cancelArmed: props.cancelArmed === true,
    runningSubagents: session.subagents.running,
    hasActivePlan: props.hasActivePlan === true,
    planVisible: props.planVisible === true,
    queued: session.queued.length,
  });
  const switcherFits = identitySwitcherFits({
    identity: session.identity,
    width: props.width,
    unicode: services.capabilities.unicode,
    rightMetricsWidth: renderColumns(rightMetrics),
    contextGap,
    leftSegmentsWidth,
  });
  const identitySwitchHint = !props.inputSuspended && showIdentitySwitcher(session) && switcherFits
    ? identitySwitchHintLabel(session.identity, { kittyKeyboard: services.capabilities.kittyKeyboard })
    : undefined;

  function focusComposer(): boolean {
    if (props.inputSuspended) return false;
    services.focus.focusRegion("composer");
    editorRef.current?.focus();
    return true;
  }

  const resetMenuState = (): void => {
    menuRef.current = { kind: "none" };
    menuKindRef.current = "none";
    acceptedSlashRef.current = undefined;
    setMenu({ kind: "none" });
    applyCompletionViewport({ type: "reset" }, { kind: "none" });
  };

  const draftActions = useDraftActions({
    editorRef,
    services,
    expandPastes: (text) => pasteRegistry.current.expand(text),
    resetRegistries: () => {
      pasteRegistry.current.clear();
      promptHistory.current.reset();
    },
    resetMenuState,
    setContentRows,
    clearPasteChips: () => setPasteChips([]),
    focusComposer,
    refreshMenu,
    syncContentRows,
    notify: (message, durationMs) =>
      notify(services, message, { key: "draft", durationMs }),
  });
  const clearDraftState = draftActions.clear;

  function hoverCompletion(index: number | undefined): void {
    applyCompletionViewport({ type: "hover", index });
  }

  function scrollCompletion(rows: number): void {
    applyCompletionViewport({ type: "scroll", rows });
  }

  function activateCompletion(index: number): void {
    focusComposer();
    const current = menuRef.current;
    if (current.kind === "none") return;
    if (current.kind === "slash") {
      runSlashCompletion(index);
      return;
    }
    if (current.items[index]?.isDir) {
      acceptSuggestion({ index, drillDir: true });
      return;
    }
    acceptSuggestion({ index });
  }

  return (
    <box
      style={{ flexDirection: "column", width: "100%", flexShrink: 0 }}
      onMouseScroll={onComposerWheel}
    >
      <CompletionMenuView
        menu={menu}
        selected={selected}
        hoveredIndex={completionView.hovered}
        viewportOffset={completionView.offset}
        theme={theme}
        width={inputWidth}
        maxRows={props.maxSuggestions ?? 10}
        floatingBottom={props.menuFloating ? boxHeight : undefined}
        onHoverIndex={hoverCompletion}
        onActivateIndex={activateCompletion}
        onScrollRows={scrollCompletion}
      />
      <ComposerInputBox
        theme={theme}
        boxRef={boxRef}
        editorRef={editorRef}
        focused={shouldOwnKeyboard}
        placeholder={composerPlaceholder({
          identity: session.identity,
          phase: props.inputSuspended ? "suspended" : props.running ? "running" : "idle",
          followUpMode: delivery,
          width: inputWidth - COMPOSER_CHROME_COLUMNS,
          newlineLabel: resolveNewlineHint(services.capabilities).label,
          identitySwitchHint,
          subagent: services.agents.viewingSubagent,
        })}
        width={inputWidth}
        boxHeight={boxHeight}
        metaShown={metaShown}
        chromeFg={chromeFg}
        keyBindings={textareaKeyBindings}
        onMouseDown={focusComposer}
        onTextareaMouseDown={clickPaste}
        onTextareaMouseMove={hoverPaste}
        onMouseOut={() => setHoveredPaste(undefined)}
        pastePreview={hoveredPaste && previewRows > 0 ? (
          <PastePreview
            entry={hoveredPaste}
            theme={theme}
            width={inputWidth - 1}
            maxRows={previewRows}
            onExpand={expandPasteChip}
          />
        ) : null}
        onMouseScroll={onComposerWheel}
        onSubmit={submit}
        onContentChange={() => {
          if (editorRef.current?.plainText !== recalledText.current) {
            recalledText.current = undefined;
            promptHistory.current.reset();
          }
          refreshMenu();
          queueMicrotask(syncContentRows);
        }}
        onCursorChange={() => {
          refreshMenu();
        }}
        onKeyDown={onKeyDown}
      />
    </box>
  );
});
