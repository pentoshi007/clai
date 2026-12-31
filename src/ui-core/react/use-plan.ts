import { useSyncExternalStore } from "react";
import type { AppServices } from "../bootstrap/composition-root.js";
import { paneDocument, type PaneDocument } from "../controllers/findings-controller.js";

export function usePaneDocument(services: AppServices): PaneDocument | undefined {
  return useSyncExternalStore(listener => {
    const unsubscribe = [services.plan.subscribe(listener), services.findings.subscribe(listener)];
    return () => { for (const off of unsubscribe) off(); };
  }, () => paneDocument(services));
}
