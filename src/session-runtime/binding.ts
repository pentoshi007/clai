import type { SessionState } from "../app/controllers/session-controller.js";
import type { AppServices } from "../ui-core/bootstrap/composition-root.js";
import { safeCwd } from "../os/cwd.js";
import type { RuntimeChildBridge } from "./child-bridge.js";

export function runtimeSessionBusy(state: SessionState): boolean {
  return (
    state.running ||
    state.compacting ||
    state.queued.length > 0 ||
    state.responder.running > 0 ||
    (state.subagents?.running ?? 0) > 0 ||
    (state.subagents?.pendingDelivery ?? 0) > 0 ||
    state.responder.ready > 0 ||
    state.responder.delivered > 0
  );
}

export function runtimeSessionActive(state: SessionState): boolean {
  return (
    state.running ||
    state.compacting ||
    state.queued.length > 0 ||
    state.responder.running > 0 ||
    (state.subagents?.running ?? 0) > 0
  );
}

export function runtimeSessionEmpty(state: SessionState, messages: number): boolean {
  return messages === 0 && !state.title && !runtimeSessionBusy(state);
}

export function bindRuntimeChildBridge(
  bridge: RuntimeChildBridge,
  services: AppServices,
  requestExit: () => void,
  requestRepaint?: (() => boolean) | undefined,
): () => Promise<void> {
  bridge.setShutdownHandler(requestExit);
  bridge.setRepaintHandler(requestRepaint);
  const report = (): void => {
    const state = services.session.getState();
    bridge.report({
      sessionId: state.sessionId,
      cwd: safeCwd(),
      busy: runtimeSessionBusy(state),
      active: runtimeSessionActive(state),
      empty: runtimeSessionEmpty(state, services.session.messages.length),
      ...(state.title ? { title: state.title } : {}),
      identity: state.identity,
    });
  };
  const unsubscribe = services.session.subscribe(report);
  report();
  return () => {
    unsubscribe();
    bridge.setRepaintHandler(undefined);
    return bridge.dispose();
  };
}
