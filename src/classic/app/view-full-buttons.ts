import type { AppServices } from "../../ui-core/bootstrap/composition-root.js";
import { showGoalStatus } from "../../ui-core/commands/goal-commands.js";
import type { OverlaySize } from "../../ui-core/layout/overlay-size.js";
import { viewFullToast } from "../../ui-core/notify.js";
import { contextLimitChipPressed, type ContextLimitHitRegion } from "../chrome/context-limit-editor.js";
import type { ToastButton } from "../chrome/toast-rows.js";
import type { MouseEvent } from "../input/key-event.js";
import type { PanelController, PanelSnapshot } from "../panels/panel-controller.js";
import { panelBodyOrigin } from "../panels/panel-frame.js";
import { pickerView } from "../panels/picker-panel.js";
import type { InkTheme } from "../render/ink-theme.js";

export interface ViewFullHitRegion extends ContextLimitHitRegion {
  readonly open: () => void;
}

export interface ViewFullButtonsInput {
  readonly services: AppServices;
  readonly panels: PanelController;
  readonly ink: InkTheme;
  readonly panel: PanelSnapshot;
  readonly size: OverlaySize;
  readonly toasts: { readonly buttons: readonly ToastButton[]; readonly left: number; readonly top: number };
  readonly goalStrip?: ContextLimitHitRegion | undefined;
}

function pickerRegions({ panels, ink, panel, size }: ViewFullButtonsInput): readonly ViewFullHitRegion[] {
  if (panel.overlay.kind !== "picker" || panel.overlay.request.descriptionLines === undefined) return [];
  const { request } = panel.overlay;
  const origin = panelBodyOrigin(size.width, size.height);
  return pickerView({ ink, columns: size.width, rows: size.height, request, state: panel.picker }).buttons.map((button) => ({
    left: size.marginX + origin.left + button.left,
    top: size.marginTop + origin.top + button.row,
    width: button.width,
    open: () => panels.viewPickerText(button.value),
  }));
}

export function viewFullHitRegions(input: ViewFullButtonsInput): readonly ViewFullHitRegion[] {
  const { services, toasts, goalStrip } = input;
  return [
    ...toasts.buttons.map(({ id, row, left, width }) => ({
      left: toasts.left + left, top: toasts.top + row, width, open: () => { viewFullToast(services, id); },
    })),
    ...pickerRegions(input),
    ...(goalStrip ? [{ ...goalStrip, open: () => { showGoalStatus(services); } }] : []),
  ];
}

export function pressViewFullButton(regions: readonly ViewFullHitRegion[], event: MouseEvent): boolean {
  const pressed = regions.find((region) => contextLimitChipPressed(region, event));
  pressed?.open();
  return pressed !== undefined;
}
