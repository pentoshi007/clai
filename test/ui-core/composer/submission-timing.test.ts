import { afterEach, expect, it, vi } from "vitest";
import { createTurnOutcome } from "../../../src/agent/turn-outcome.js";
import type { RunTurnHandlers, RunTurnRequest } from "../../../src/app/ports/agent-port.js";
import { resetCatalogPrefetchState } from "../../../src/llm/catalog-prefetch.js";
import * as discovery from "../../../src/llm/model-discovery.js";
import { createCompositionRoot } from "../../../src/ui-core/bootstrap/composition-root.js";
import { submitComposerPrompt } from "../../../src/ui-core/composer/submit-composer-prompt.js";
import { transcriptItems } from "../../../src/ui-core/state/transcript-types.js";

function delayedSession(identity: "developer" | "hacker") {
  const catalog = Promise.withResolvers<string[]>();
  vi.spyOn(discovery, "listProviderModels").mockReturnValue(catalog.promise);
  const runTurn = vi.fn(async (request: RunTurnRequest, { onEvent }: RunTurnHandlers) => {
    onEvent({ type: "turn-start", prompt: request.prompt });
    return createTurnOutcome({ status: "succeeded", answer: "ok", steps: 1, remainingCriteria: [] });
  });
  const services = createCompositionRoot({
    noHistory: true, identity, mode: "agent", provider: "opencode-go", model: "test-model", agent: { runTurn },
  });
  const users = () => transcriptItems(services.transcript.getState()).filter(item => item.kind === "user").map(item => item.text);
  return { services, catalog, runTurn, users };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetCatalogPrefetchState();
});

it.each(["developer", "hacker"] as const)("starts the %s transcript synchronously and displays the label exactly once", async identity => {
  const { services, catalog, runTurn, users } = delayedSession(identity);
  const pending = services.session.submit("expanded prompt", { displayPrompt: "visible prompt" });
  try {
    expect(users()).toEqual(["visible prompt"]);
    expect(services.session.getState().running).toBe(true);
    expect(runTurn).not.toHaveBeenCalled();
    catalog.resolve([]);
    expect((await pending).status).toBe("completed");
    expect(runTurn).toHaveBeenCalledOnce();
    expect(runTurn.mock.calls[0]?.[0]).toMatchObject({ prompt: "expanded prompt", identity });
    expect(users()).toEqual(["visible prompt"]);
  } finally {
    catalog.resolve([]);
    await pending;
    services.dispose();
  }
});

it("queues follow-ups and stops without waiting for shared catalog work or calling the model", async () => {
  const { services, catalog, runTurn, users } = delayedSession("developer");
  const { session } = services;
  const pending = submitComposerPrompt(services, "first message");
  try {
    expect(users()).toEqual(["first message"]);
    session.toggleFollowUpMode();
    await submitComposerPrompt(services, "next message");
    expect(session.queued()).toEqual(["next message"]);
    session.abort();
    await pending;
    expect(session.getState().running).toBe(false);
    expect(users()).toEqual(["first message"]);
    expect(runTurn).not.toHaveBeenCalled();
  } finally {
    catalog.resolve([]);
    await pending;
    services.dispose();
  }
});

it("keeps hidden turns hidden even when discovery fails", async () => {
  const { services, catalog, runTurn, users } = delayedSession("developer");
  try {
    const pending = services.session.submit("internal work", { displayPrompt: null });
    expect(users()).toEqual([]);
    catalog.reject(new Error("catalog offline"));
    expect((await pending).status).toBe("completed");
    expect(runTurn).toHaveBeenCalledOnce();
    expect(users()).toEqual([]);
  } finally {
    services.dispose();
  }
});
