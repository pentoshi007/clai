import type { AppServices } from "../../ui-core/bootstrap/composition-root.js";
import type { SelectionCopyResult } from "../../ui-core/controllers/selection-controller.js";
import { notify } from "../../ui-core/notify.js";

const COPY_TOAST = { key: "copy", durationMs: 1800 };

export function notifyCopyResult(services: AppServices, status: SelectionCopyResult["status"]): void {
  if (status === "copied") notify(services, "Copied selection", { ...COPY_TOAST, level: "success" });
  else if (status === "empty") notify(services, "Nothing to copy", COPY_TOAST);
  else notify(services, "Copy failed", { ...COPY_TOAST, level: "warn" });
}

export async function copySelectedText(services: AppServices, text: string): Promise<void> {
  if (text.trim() === "") return;
  try {
    await services.ports.clipboard.writeText(text);
    notifyCopyResult(services, "copied");
  } catch {
    notifyCopyResult(services, "failed");
  }
}
