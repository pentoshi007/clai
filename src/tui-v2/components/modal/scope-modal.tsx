/** @jsxImportSource @opentui/react */

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useKeyboard } from "@opentui/react";
import { TextAttributes, type KeyEvent, type ScrollBoxRenderable } from "@opentui/core";
import type { ScopeTargetLists } from "../../../store/scope.js";
import { assertDistinctScopeRules, normalizeScopeRules } from "../../../store/scope-targets.js";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import type { ScopeEditorRequest } from "../../../ui-core/controllers/overlay-controller.js";
import { colorHex, type Theme } from "../../../ui-core/rendering/theme.js";
import { chordFromKeyEvent } from "../../input/chord-from-opentui-key.js";
import { bgColor } from "../../rendering/terminal-color.js";

export interface ScopeModalProps {
  readonly services: AppServices;
  readonly theme: Theme;
  readonly request: ScopeEditorRequest;
  readonly docked?: boolean | undefined;
}

const targetLists = ["authorizedTargets", "excludedTargets"] as const;
type ListName = typeof targetLists[number];
type ScopeRow = { readonly id: number; readonly text: string };
type ScopeRows = Record<ListName, ScopeRow[]>;
let nextRowId = 1;

function scopeRow(text = ""): ScopeRow {
  return { id: nextRowId++, text };
}

function readScopeRows(rows: ScopeRows): ScopeTargetLists {
  const authorizedTargets = normalizeScopeRules(rows.authorizedTargets.map((row) => row.text));
  const excludedTargets = normalizeScopeRules(rows.excludedTargets.map((row) => row.text));
  assertDistinctScopeRules(authorizedTargets, excludedTargets);
  return { authorizedTargets, excludedTargets };
}

function useScopeDraft({ request, services }: ScopeModalProps) {
  const [draft, setDraft] = useState<ScopeRows>(() => ({
    authorizedTargets: [...request.initialTargets.map(scopeRow), scopeRow()],
    excludedTargets: [...(request.initialExcludedTargets ?? []).map(scopeRow), scopeRow()],
  }));
  const [active, setActive] = useState<ListName>("authorizedTargets");
  const [focus, setFocus] = useState(0);
  const [error, setError] = useState("");
  const rows = draft[active];
  const setRows = (next: ScopeRow[]): void => {
    setDraft((previous) => ({ ...previous, [active]: next }));
    setError("");
  };
  const switchList = (list: ListName): void => {
    setActive(list);
    setFocus(0);
  };
  const edit = (index: number, text: string): void => {
    setRows(rows.map((row, position) => position === index ? { ...row, text } : row));
    setFocus(index);
  };
  const remove = (index: number): void => {
    const next = rows.filter((_, position) => position !== index);
    if (!next.length) next.push(scopeRow());
    setRows(next);
    setFocus(Math.min(index, next.length - 1));
  };
  const add = (): void => {
    setRows([...rows, scopeRow()]);
    setFocus(rows.length);
  };
  const clear = (): void => { setRows([scopeRow()]); setFocus(0); };
  const cancel = (): void => { services.overlay.answerScope(undefined); };
  const save = (): void => {
    try { services.overlay.answerScope(readScopeRows(draft)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return { draft, rows, active, focus, error, setFocus, switchList, edit, add, remove, clear, cancel, save };
}

type ScopeDraft = ReturnType<typeof useScopeDraft>;

function scopeAction(key: KeyEvent, state: ScopeDraft): (() => void) | undefined {
  switch (chordFromKeyEvent(key)) {
    case "escape": return state.cancel;
    case "tab":
    case "shift+tab": return () => state.switchList(state.active === "authorizedTargets" ? "excludedTargets" : "authorizedTargets");
    case "up": return () => state.setFocus(Math.max(0, state.focus - 1));
    case "down": return () => state.setFocus(Math.min(state.rows.length - 1, state.focus + 1));
    case "ctrl+a": return state.add;
    case "ctrl+d": return () => state.remove(state.focus);
    case "ctrl+r": return state.clear;
    case "ctrl+s":
    case "ctrl+enter":
    case "meta+enter":
    case "enter": return state.save;
    default: return undefined;
  }
}

function ScopeTabs({ state, theme }: { state: ScopeDraft; theme: Theme }): ReactNode {
  return (
    <box style={{ flexDirection: "row", gap: 1 }}>
      {targetLists.map((list) => {
        const active = state.active === list;
        const label = list === "authorizedTargets" ? "In scope" : "Excluded";
        const count = state.draft[list].filter(({ text }) => text.trim()).length;
        return <text key={list} content={active ? `[${label} (${count})]` : `${label} (${count})`}
          style={{ fg: active ? theme.foreground : theme.muted, ...(active ? { attributes: TextAttributes.BOLD } : {}) }}
          onMouseDown={() => state.switchList(list)} />;
      })}
    </box>
  );
}

function ScopeInputs({ state, theme }: { state: ScopeDraft; theme: Theme }): ReactNode {
  const viewport = useRef<ScrollBoxRenderable | null>(null);
  const focusedRow = state.rows[state.focus]?.id;
  useEffect(() => {
    const frame = requestAnimationFrame(() => viewport.current?.scrollChildIntoView(`scope-row-${focusedRow}`));
    return () => cancelAnimationFrame(frame);
  }, [focusedRow]);
  return (
    <scrollbox ref={viewport} id="scope-rules" style={{ height: Math.min(state.rows.length, 8), width: "100%" }}>
      {state.rows.map((row, index) => (
        <box key={row.id} id={`scope-row-${row.id}`} style={{ flexDirection: "row", width: "100%" }}>
          <text content={`${index + 1}. `} style={{ fg: theme.muted, width: 4, flexShrink: 0 }} />
          <input
            id={`scope-rule-${index}`}
            value={row.text}
            focused={state.focus === index}
            placeholder="host, *.domain or CIDR"
            onInput={(text) => state.edit(index, text)}
            onMouseDown={() => state.setFocus(index)}
            backgroundColor={bgColor(theme.background)}
            textColor={theme.foreground}
            focusedBackgroundColor={bgColor(theme.background)}
            focusedTextColor={theme.foreground}
            cursorColor={colorHex(theme.aqua)}
            style={{ flexGrow: 1, minWidth: 0 }}
          />
          <text content=" × " style={{ fg: theme.white, bg: theme.failedBg, attributes: TextAttributes.BOLD }} onMouseDown={() => state.remove(index)} />
        </box>
      ))}
    </scrollbox>
  );
}

function ScopeButtons({ state, theme }: { state: ScopeDraft; theme: Theme }): ReactNode {
  return (
    <box style={{ flexDirection: "row", gap: 1 }}>
      <text content=" + add " style={{ fg: theme.foreground, bg: theme.chip }} onMouseDown={state.add} />
      <text content=" Save " style={{ fg: colorHex(theme.background), bg: theme.success, attributes: TextAttributes.BOLD }} onMouseDown={state.save} />
      <text content=" Clear list " style={{ fg: theme.white, bg: theme.failedBg }} onMouseDown={state.clear} />
      <text content=" Cancel " style={{ fg: theme.foreground, bg: theme.chip }} onMouseDown={state.cancel} />
    </box>
  );
}

export function ScopeModal(props: ScopeModalProps): ReactNode {
  const { theme, docked } = props;
  const state = useScopeDraft(props);
  useKeyboard((key: KeyEvent) => {
    if (key.eventType === "release") return;
    const action = scopeAction(key, state);
    if (!action) return;
    key.preventDefault();
    action();
  });
  const empty = targetLists.every((list) => state.draft[list].every((row) => !row.text.trim()));
  return (
    <box border borderStyle="rounded" style={{
      flexDirection: "column", width: docked ? "100%" : "80%", borderColor: colorHex(theme.aqua),
      backgroundColor: theme.statusBackground, paddingLeft: 1, paddingRight: 1,
    }}>
      <text content=" ENGAGEMENT SCOPE " style={{ fg: colorHex(theme.background), bg: colorHex(theme.aqua), attributes: TextAttributes.BOLD }} />
      <ScopeTabs state={state} theme={theme} />
      <ScopeInputs state={state} theme={theme} />
      <ScopeButtons state={state} theme={theme} />
      <text content={empty ? "Saving both lists empty disables scope." : "Exclusions win. Save applies both lists to this session."}
        style={{ fg: theme.muted }} />
      {state.error ? <text content={state.error} style={{ fg: theme.foreground, bg: theme.failedBg }} /> : null}
      <text content="Tab lists · Enter save · Ctrl+A add · Ctrl+D remove · Esc cancel" style={{ fg: theme.muted }} />
    </box>
  );
}
