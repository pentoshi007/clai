import { useSyncExternalStore, type ReactNode } from "react";
import type { BackgroundJob } from "../../app/ports/jobs-port.js";
import type { InkTheme } from "../render/ink-theme.js";
import { ConfirmPanel } from "./ConfirmPanel.js";
import { JobsPanel } from "./JobsPanel.js";
import { KeysPanel } from "./KeysPanel.js";
import { PagerPanel } from "./PagerPanel.js";
import { pagerContextChip } from "./pager-context-limit.js";
import { pagerPaintOptions, pagerSubagentView, pagerViewModel } from "./pager-panel.js";
import { pagerCommandColor } from "../../ui-core/rendering/pager-regions.js";
import type { PanelController, PanelSnapshot } from "./panel-controller.js";
import { PickerPanel } from "./PickerPanel.js";
import { PromptActionsPanel } from "./PromptActionsPanel.js";
import { QuestionPanel } from "./QuestionPanel.js";
import { ScopePanel } from "./ScopePanel.js";
import { SecretPanel } from "./SecretPanel.js";
import { TextEditorPanel } from "./TextEditorPanel.js";

export interface PanelHostProps {
  readonly controller: PanelController;
  readonly ink: InkTheme;
  readonly columns: number;
  readonly rows: number;
  readonly jobs: readonly BackgroundJob[];
  readonly now: number;
}

export function usePanelSnapshot(controller: PanelController): PanelSnapshot {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

export function PanelHost(props: PanelHostProps): ReactNode {
  const snapshot = usePanelSnapshot(props.controller);
  const shared = { ink: props.ink, columns: props.columns, rows: props.rows };
  if (props.rows <= 0) return null;
  const overlay = snapshot.overlay;

  switch (overlay.kind) {
    case "picker":
      return <PickerPanel {...shared} request={overlay.request} state={snapshot.picker} />;
    case "pager": {
      const commandTone = overlay.source?.commandTone?.() ?? overlay.regions?.inputTone;
      const title = commandTone ? props.ink.fg(pagerCommandColor(commandTone), overlay.title) : overlay.title;
      const subagent = pagerSubagentView(overlay, snapshot.pagerBody, props.ink);
      const view = pagerViewModel(
        snapshot.pagerBody,
        props.columns,
        props.rows,
        snapshot.pager.format,
        false,
        props.ink,
        subagent ? undefined : pagerPaintOptions(overlay, props.ink, snapshot.pagerPageOffset),
        subagent,
        overlay.source,
      );
      return (
        <PagerPanel
          {...shared}
          title={title}
          lines={view.lines}
          searchLines={view.searchLines}
          state={snapshot.pager}
          live={snapshot.pagerLive}
          contextChip={pagerContextChip(overlay.source)}
          source={snapshot.pagerBody}
        />
      );
    }
    case "jobs":
      return (
        <JobsPanel {...shared} jobs={props.jobs} state={snapshot.jobs} now={props.now} />
      );
    case "confirm":
      return <ConfirmPanel {...shared} request={overlay.request} />;
    case "secret":
      return <SecretPanel {...shared} request={overlay.request} state={snapshot.secret} />;
    case "text-editor":
      return (
        <TextEditorPanel
          {...shared}
          request={overlay.request}
          state={snapshot.textEditor}
        />
      );
    case "scope-editor":
      return <ScopePanel {...shared} state={snapshot.scope} />;
    case "question":
      return <QuestionPanel {...shared} request={overlay.request} state={snapshot.question} />;
    case "keys-editor":
      return <KeysPanel {...shared} request={overlay.request} state={snapshot.keys} />;
    case "prompt-actions":
      return (
        <PromptActionsPanel
          {...shared}
          request={overlay.request}
          state={snapshot.promptActions}
        />
      );
    default:
      break;
  }

  return null;
}
