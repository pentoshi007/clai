
import type { OverlayController } from "./controllers/overlay-controller.js";
import { toastFullText, type ToastController, type ToastLevel } from "./controllers/toast-controller.js";

const LEVEL_TITLES: Readonly<Record<ToastLevel, string>> = {
  info: "Message",
  success: "Message",
  warn: "Warning",
  error: "Error",
};

export interface NotifyTarget {
  readonly toast: ToastController;
}

export interface NotifyOptions {
  readonly level?: ToastLevel | undefined;
  readonly durationMs?: number | undefined;
  readonly key?: string | undefined;
}

export function notify(
  services: NotifyTarget,
  message: string,
  options: NotifyOptions = {},
): void {
  services.toast.show(message, {
    level: options.level ?? "info",
    ...(options.durationMs !== undefined
      ? { durationMs: options.durationMs }
      : {}),
    ...(options.key !== undefined ? { key: options.key } : {}),
  });
}

export function viewFullToast(
  services: NotifyTarget & { readonly overlay: OverlayController },
  id?: string,
): boolean {
  const item = services.toast.find(id);
  if (!item || !services.overlay.openPager(LEVEL_TITLES[item.level], toastFullText(item), undefined, undefined, "plain")) return false;
  services.toast.dismiss(item.id);
  return true;
}

export function notifySuccess(
  services: NotifyTarget,
  message: string,
  options: Omit<NotifyOptions, "level"> = {},
): void {
  notify(services, message, { ...options, level: "success" });
}

export function notifyWarn(
  services: NotifyTarget,
  message: string,
  options: Omit<NotifyOptions, "level"> = {},
): void {
  notify(services, message, { ...options, level: "warn" });
}

export function notifyError(
  services: NotifyTarget,
  message: string,
  options: Omit<NotifyOptions, "level"> = {},
): void {
  notify(services, message, { ...options, level: "error" });
}
