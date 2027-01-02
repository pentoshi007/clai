import { createElement } from "react";
import { render } from "ink-testing-library";
import { expect, it, vi } from "vitest";
import { ClassicApp } from "../../../src/classic/app/ClassicApp.js";
import { stripAnsi } from "../../../src/classic/render/measure.js";
import { ServicesProvider } from "../../../src/ui-core/react/providers.js";
import { heldComposerTurn } from "../../fixtures/held-composer-turn.js";
import { createHarness } from "./harness.js";

it("routes Classic Tab and Enter to the selected busy mode without touching the draft", async () => {
  const h = createHarness({ agent: heldComposerTurn, commands: true });
  const { session } = h.services;
  const enqueue = vi.spyOn(session, "enqueue");
  const ui = render(createElement(ServicesProvider, {
    services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }),
  }));
  const frame = () => stripAnsi(ui.lastFrame() ?? "");
  let active = session.submit("hold this turn");
  try {
    await vi.waitFor(() => expect(frame()).toContain("type to steer a message"));
    expect(frame()).toContain("Tab to queue");
    h.wiring.composer.setText("revise this");
    h.wiring.handleData("\r");
    expect(enqueue).toHaveBeenLastCalledWith("revise this", { delivery: "steer" });
    h.wiring.composer.setText("do this later");
    h.wiring.handleData("\t");
    expect(h.wiring.composer.text).toBe("do this later");
    await vi.waitFor(() => expect(frame()).toContain("Tab to steer"));
    h.wiring.handleData("\r");
    expect(enqueue).toHaveBeenLastCalledWith("do this later", { delivery: "queue" });
    await vi.waitFor(() => expect(frame()).toContain("type to queue a message"));
    h.wiring.composer.setText("/hel");
    h.wiring.handleData("\t");
    expect(h.wiring.composer.text).toMatch(/^\/help/);
    expect(session.getState().followUpMode).toBe("queue");
    h.wiring.composer.clear();
    h.wiring.handleData("\t");
    expect(session.getState().followUpMode).toBe("steer");
    h.wiring.handleData("\t");
    session.abort();
    await active;
    await vi.waitFor(() => expect(frame()).toContain("ask anything"));
    expect(frame()).not.toContain("Tab to steer");
    active = session.submit("next turn");
    expect(session.getState().followUpMode).toBe("steer");
  } finally {
    session.abort();
    await active;
    ui.unmount();
    ui.cleanup();
    h.dispose();
  }
});

it("shows the submitted draft once in Classic while the catalog is pending", async () => {
  const catalog = Promise.withResolvers<string[]>();
  const discovery = await import("../../../src/llm/model-discovery.js");
  const list = vi.spyOn(discovery, "listProviderModels").mockReturnValue(catalog.promise);
  const run = vi.spyOn(heldComposerTurn, "runTurn");
  const h = createHarness({ agent: heldComposerTurn });
  const { session } = h.services;
  session.setProvider("opencode-go");
  const ui = render(createElement(ServicesProvider, {
    services: h.services, children: createElement(ClassicApp, { wiring: h.wiring }),
  }));
  const frame = () => stripAnsi(ui.lastFrame() ?? "");
  try {
    h.wiring.composer.setText("show my prompt now");
    h.wiring.handleData("\r");
    expect(h.wiring.composer.text).toBe("");
    expect(list).toHaveBeenCalledWith("opencode-go");
    await vi.waitFor(() => expect(frame()).toContain("type to steer a message"));
    expect(frame().match(/show my prompt now/g)).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
    catalog.resolve([]);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(frame().match(/show my prompt now/g)).toHaveLength(1);
  } finally {
    catalog.resolve([]);
    const ended = new Promise<void>(resolve => session.onTurnEnd(() => resolve()));
    if (session.getState().running) {
      session.abort();
      await ended;
    }
    ui.unmount();
    ui.cleanup();
    h.dispose();
  }
});
