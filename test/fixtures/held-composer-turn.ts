import type { AgentPort } from "../../src/app/ports/agent-port.js";

export const heldComposerTurn: AgentPort = {
  reportsModelSubmission: true,
  async runTurn(_request, { onEvent, signal }) {
    if (!signal) throw new Error("missing foreground signal");
    signal.throwIfAborted();
    onEvent({ type: "model-submitted" });
    return new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")), { once: true });
    });
  },
};
