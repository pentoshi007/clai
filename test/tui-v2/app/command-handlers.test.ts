import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asPlanId, asSessionId, asToolCallId } from "../../../src/app/events/app-event.js";
import { EventSequencer } from "../../../src/app/events/sequencer.js";
import { getConfig, updateConfig } from "../../../src/store/config.js";
import { purgeSession, upsertSession } from "../../../src/store/history.js";
import * as keys from "../../../src/store/keys.js";
import {
  createCompositionRoot,
  type AppServices,
  type CompositionOptions,
} from "../../../src/ui-core/bootstrap/composition-root.js";
import { attachCommandHandlers } from "../../../src/ui-core/commands/command-handlers.js";
import { detectCapabilities } from "../../../src/ui-core/bootstrap/capabilities.js";
import type { PersistencePort } from "../../../src/app/ports/persistence-port.js";

function fakePersistence(): PersistencePort {
  return {
    async saveSession() {},
    async loadPlan() {
      return undefined;
    },
    async savePlan() {},
    async deletePlan() {},
  };
}

function buildServices(overrides: CompositionOptions = {}): AppServices {
  const services = createCompositionRoot({
    persistence: fakePersistence(),
    capabilities: detectCapabilities({
      env: {},
      stdoutIsTTY: true,
      stdinIsTTY: true,
      columns: 120,
      rows: 40,
    }),
    ...overrides,
  });
  attachCommandHandlers(services);
  return services;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("command handlers (V2-072..075)", () => {
  beforeEach(() => {
    updateConfig({ disableKeychain: true });
  });

  it("/effort with no args opens a reasoning picker; selecting applies it", async () => {
    const services = buildServices();
    await services.commands.dispatch({ name: "effort", args: "" });
    const state = services.overlay.getState();
    expect(state.kind).toBe("picker");
    if (state.kind === "picker") {
      expect(state.request.title).toContain("Reasoning");
      services.overlay.selectPicker("high");
    }
    expect(services.session.getState().thinking).toEqual({ enabled: true, effort: "high" });
    expect(services.overlay.getState().kind).toBe("none");
  });

  it("/effort off disables thinking directly, without opening a picker", async () => {
    updateConfig({ thinking: { enabled: true, effort: "medium" } });
    const services = buildServices();
    await services.commands.dispatch({ name: "effort", args: "off" });
    expect(services.session.getState().thinking.enabled).toBe(false);
    expect(getConfig().thinking.enabled).toBe(true);
    expect(services.overlay.getState().kind).toBe("none");
  });

  it("/permissions offers all three modes and persists full access", async () => {
    const services = buildServices();
    updateConfig({ permissions: "default" });
    await services.commands.dispatch({ name: "permissions", args: "" });
    const state = services.overlay.getState();
    expect(state.kind).toBe("picker");
    if (state.kind === "picker") {
      expect(state.request.options.map((o) => o.value)).toEqual(["default", "allow-all", "full-access"]);
      expect(state.request.options[1]?.label).toBe("auto-allow");
      expect(state.request.options[2]?.label).toBe("full-access everywhere");
      expect(state.request.options[0]?.active).toBe(true);
      services.overlay.selectPicker("full-access");
    }
    expect(getConfig().permissions).toBe("full-access");
    expect(services.overlay.getState().kind).toBe("none");
  });

  it.each(["auto-allow", "full-access"])("/permissions %s applies directly", async (value) => {
    const services = buildServices();
    await services.commands.dispatch({ name: "permissions", args: value });
    expect(getConfig().permissions).toBe(value === "auto-allow" ? "allow-all" : value);
  });

  it("invalid permission choices retain the current mode and report an error", async () => {
    const services = buildServices();
    updateConfig({ permissions: "default" });
    await services.commands.dispatch({ name: "permissions", args: "invalid" });
    expect(getConfig().permissions).toBe("default");
    expect(services.overlay.getState().kind).toBe("none");
  });

  it("/permissions allow-all applies directly", async () => {
    const services = buildServices();
    await services.commands.dispatch({ name: "permissions", args: "allow-all" });
    expect(getConfig().permissions).toBe("allow-all");
  });

  it("/model <name> sets the model for the session without writing global config", async () => {
    const services = buildServices();
    services.session.setProvider("nvidia");
    const globalBefore = getConfig().providerModels.nvidia;
    await services.commands.dispatch({ name: "model", args: "meta/llama-3.3-70b-instruct" });
    expect(services.session.getState().model).toBe("meta/llama-3.3-70b-instruct");
    expect(getConfig().providerModels.nvidia).toBe(globalBefore);
  });

  it("/model with no args opens a picker (static known list when API empty)", async () => {
    const services = buildServices();
    services.session.setProvider("nvidia");
    const { getProvider } = await import("../../../src/llm/router.js");
    const impl = getProvider("nvidia");
    // Force known-list path without a network call.
    const spy = vi.spyOn(impl, "listModels" as "listModels").mockResolvedValue([]);

    await services.commands.dispatch({ name: "model", args: "" });
    await waitUntil(() => services.overlay.getState().kind === "picker");
    const state = services.overlay.getState();
    expect(state.kind).toBe("picker");
    let picked: string | undefined;
    if (state.kind === "picker") {
      expect(state.request.options.length).toBeGreaterThan(0);
      expect(state.request.title).not.toMatch(/· live$/);
      picked = state.request.options[0]!.value;
      services.overlay.selectPicker(picked);
    }
    expect(services.session.getState().model).toBe(picked);
    spy.mockRestore();
  });

  it("/model refreshes via provider.listModels when available", async () => {
    const services = buildServices();
    services.session.setProvider("nvidia");
    const { nvidiaProvider } = await import("../../../src/llm/nvidia.js");
    const live = ["live-model-a", "live-model-b", "meta/llama-3.3-70b-instruct"];
    const listModels = vi.fn(async () => live);
    const spy = vi.spyOn(nvidiaProvider, "listModels").mockImplementation(listModels);

    await services.commands.dispatch({ name: "model", args: "" });
    await waitUntil(() => services.overlay.getState().kind === "picker");
    const state = services.overlay.getState();
    expect(listModels).toHaveBeenCalled();
    expect(state.kind).toBe("picker");
    if (state.kind === "picker") {
      expect(state.request.title).toMatch(/live/i);
      expect(state.request.options.map((o) => o.value)).toEqual(
        expect.arrayContaining(["live-model-a", "live-model-b"]),
      );
      services.overlay.selectPicker("live-model-a");
    }
    expect(services.session.getState().model).toBe("live-model-a");
    spy.mockRestore();
  });

  it("/model falls back to known models when listModels fails", async () => {
    const services = buildServices();
    services.session.setProvider("nvidia");
    const { getProvider } = await import("../../../src/llm/router.js");
    const impl = getProvider("nvidia");
    const spy = vi
      .spyOn(impl, "listModels" as "listModels")
      .mockRejectedValue(new Error("network down"));

    await services.commands.dispatch({ name: "model", args: "" });
    await waitUntil(() => services.overlay.getState().kind === "picker");
    const state = services.overlay.getState();
    expect(state.kind).toBe("picker");
    if (state.kind === "picker") {
      expect(state.request.options.length).toBeGreaterThan(0);
      expect(state.request.title).not.toMatch(/· live$/);
      services.overlay.close();
    }
    spy.mockRestore();
  });

  it("/history with no local messages settles without hanging", async () => {
    const services = buildServices();
    await services.commands.dispatch({ name: "history", args: "" });
    // Disk may have saved sessions (picker) or none (notice) — either is fine.
    const kind = services.overlay.getState().kind;
    expect(["none", "picker"]).toContain(kind);
    if (kind === "picker") services.overlay.close();
  });

  it("/history opens a picker that includes the current session when messages exist", async () => {
    const services = buildServices();
    services.session.loadHistory([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }]);
    const dispatched = services.commands.dispatch({ name: "history", args: "" });
    await waitUntil(() => services.overlay.getState().kind === "picker");
    await dispatched;
    const state = services.overlay.getState();
    expect(state.kind).toBe("picker");
    if (state.kind === "picker") {
      expect(state.request.options[0]?.value).toBe("__current__");
      services.overlay.selectPicker("__current__");
    }
    expect(services.overlay.getState().kind).toBe("none");
  });

  it("routes a live history switch through the durable client without replacing current state", async () => {
    const targetId = `tui-switch-target-${Date.now()}`;
    await upsertSession(targetId, [
      { role: "user", content: "target prompt" },
      { role: "assistant", content: "target answer" },
    ]);
    const requestSessionSwitch = vi.fn(() => true);
    const services = buildServices({ requestSessionSwitch });
    services.session.loadHistory([{ role: "user", content: "current work" }]);
    const currentId = services.session.sessionId;
    const currentState = services.session.getState();
    const state = vi
      .spyOn(services.session, "getState")
      .mockImplementation(() => ({ ...currentState, running: true }));
    try {
      await services.commands.dispatch({ name: "history", args: "" });
      await waitUntil(() => services.overlay.getState().kind === "picker");
      services.overlay.selectPicker(targetId);
      await vi.waitFor(() =>
        expect(requestSessionSwitch).toHaveBeenCalledWith(targetId, false),
      );
      expect(services.session.sessionId).toBe(currentId);
    } finally {
      state.mockRestore();
      services.dispose();
      await purgeSession(targetId);
    }
  });

  it("bare /plan enters plan mode with an existing plan; /view-plan pages without changing mode", async () => {
    const services = buildServices();
    services.plan.observe(
      new EventSequencer(asSessionId("s1")).build(
        "plan-updated",
        {
          planId: asPlanId("p1"),
          plan: {
            sessionId: "s1",
            goal: "Ship it",
            detail: "step by step",
            tasks: [],
            status: "draft",
            kind: "coding",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
        undefined,
      ),
    );
    await services.commands.dispatch({ name: "plan", args: "" });
    expect(services.session.getState().mode).toBe("plan");
    expect(services.overlay.getState().kind).toBe("none");

    await services.commands.dispatch({ name: "ask", args: "" });
    await services.commands.dispatch({ name: "view-plan", args: "" });
    await waitUntil(() => services.overlay.getState().kind === "pager");
    expect(services.session.getState().mode).toBe("ask");
    expect(getConfig()).not.toHaveProperty("defaultMode");
    const state = services.overlay.getState();
    expect(state.kind).toBe("pager");
    if (state.kind === "pager") {
      expect(state.title).toContain("Ship it");
      expect(state.body).toContain("step by step");
    }
  });

  it("/output last opens the pager with the last tool call's spooled output", async () => {
    const services = buildServices();
    const sequencer = new EventSequencer(asSessionId("s1"));
    const toolCallId = asToolCallId("tool-1");
    services.session.spool.append(toolCallId, "hello from the tool\n");
    services.transcript.dispatch(
      sequencer.build("tool-call", { toolCallId, name: "fs.read", argsDisplay: "a.txt" }, undefined),
    );
    services.transcript.dispatch(
      sequencer.build(
        "tool-result",
        { toolCallId, ok: true, exitCode: 0, summary: "done" },
        undefined,
      ),
    );
    await services.commands.dispatch({ name: "output", args: "last" });
    const state = services.overlay.getState();
    expect(state.kind).toBe("pager");
    if (state.kind === "pager") expect(state.body).toContain("hello from the tool");
  });

  it("/output with no args toggles global tool-output expansion", async () => {
    const services = buildServices();
    const sequencer = new EventSequencer(asSessionId("s1"));
    const toolCallId = asToolCallId("tool-1");
    services.transcript.dispatch(
      sequencer.build("tool-call", { toolCallId, name: "fs.read", argsDisplay: "a.txt" }, undefined),
    );
    expect(services.transcript.getState().expandOutputGlobal).toBe(false);
    await services.commands.dispatch({ name: "output", args: "" });
    expect(services.transcript.getState().expandOutputGlobal).toBe(true);
    expect(services.overlay.getState().kind).toBe("none");
  });

  it("/output with no tool calls yet emits a toast", async () => {
    const services = buildServices();
    await services.commands.dispatch({ name: "output", args: "" });
    expect(services.overlay.getState().kind).toBe("none");
    // Chrome feedback is toast-only (not a transcript notice row).
    expect(
      services.toast.getToasts().some((t) => t.message.includes("no tool output")),
    ).toBe(true);
  });

  it("activates a provider that already has a stored key without prompting for a secret", async () => {
    const { getProvider } = await import("../../../src/llm/router.js");
    const listModels = vi.spyOn(getProvider("ollama"), "listModels").mockResolvedValue([]);
    try {
      const services = buildServices();
      await services.commands.dispatch({ name: "provider", args: "ollama" });
      expect(services.session.getState().provider).toBe("ollama");
      await waitUntil(() => services.overlay.getState().kind === "picker");
      const state = services.overlay.getState();
      expect(state.kind).toBe("picker");
      if (state.kind === "picker") expect(state.request.title).toMatch(/Models.*ollama/i);
      expect(listModels).toHaveBeenCalled();
    } finally {
      listModels.mockRestore();
    }
  });

  it("prompts for a secret when a provider has no key, and applies it once entered", async () => {
    const original = process.env.BYNARA_API_KEY;
    delete process.env.BYNARA_API_KEY;
    const getSecret = vi.spyOn(keys, "getProviderSecret").mockResolvedValue({ source: "missing" });
    const setSecret = vi.spyOn(keys, "setProviderSecret").mockResolvedValue("fallback");
    const { getProvider } = await import("../../../src/llm/router.js");
    const listModels = vi
      .spyOn(getProvider("bynara"), "listModels" as "listModels")
      .mockResolvedValue([]);
    try {
      const services = buildServices();
      const dispatched = services.commands.dispatch({ name: "provider", args: "bynara" });
      await waitUntil(() => services.overlay.getState().kind === "secret");
      const state = services.overlay.getState();
      expect(state.kind).toBe("secret");
      if (state.kind === "secret") services.overlay.answerSecret("test-key-12345678");
      await dispatched;
      await waitUntil(() => services.session.getState().provider === "bynara");
      expect(setSecret).toHaveBeenCalledWith("bynara", "test-key-12345678");
      await waitUntil(() => services.overlay.getState().kind === "picker");
      const pickerState = services.overlay.getState();
      expect(pickerState.kind).toBe("picker");
      if (pickerState.kind === "picker") expect(pickerState.request.title).toMatch(/Models.*bynara/i);
    } finally {
      listModels.mockRestore();
      getSecret.mockRestore();
      setSecret.mockRestore();
      if (original === undefined) delete process.env.BYNARA_API_KEY;
      else process.env.BYNARA_API_KEY = original;
    }
  });

  it("/provider picker lists built-ins plus an add-custom-provider row", async () => {
    const services = buildServices();
    await services.commands.dispatch({ name: "provider", args: "" });
    await waitUntil(() => services.overlay.getState().kind === "picker");
    const state = services.overlay.getState();
    expect(state.kind).toBe("picker");
    if (state.kind === "picker") {
      const values = state.request.options.map((o) => o.value);
      expect(values).toContain("__add_custom_provider__");
      expect(values).toContain("nvidia");
      expect(values).toContain("nvidia");
    }
    services.overlay.close();
  });

  it("/provider picker shows a previously-added custom provider", async () => {
    const { addCustomProvider, getCustomProviders } = await import(
      "../../../src/store/config.js"
    );
    addCustomProvider({
      id: "mycustom",
      displayName: "My Custom",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "m1",
    });
    try {
      const services = buildServices();
      await services.commands.dispatch({ name: "provider", args: "" });
      await waitUntil(() => services.overlay.getState().kind === "picker");
      const state = services.overlay.getState();
      expect(state.kind).toBe("picker");
      if (state.kind === "picker") {
        const values = state.request.options.map((o) => o.value);
        expect(values).toContain("mycustom");
      }
      services.overlay.close();
      expect(getCustomProviders().some((d) => d.id === "mycustom")).toBe(true);
    } finally {
      const { removeCustomProvider } = await import("../../../src/store/config.js");
      removeCustomProvider("mycustom");
    }
  });

  it("/provider picker shows a remove-custom-provider row when customs exist", async () => {
    const { addCustomProvider } = await import("../../../src/store/config.js");
    addCustomProvider({
      id: "removeme",
      displayName: "Remove Me",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "m1",
    });
    try {
      const services = buildServices();
      await services.commands.dispatch({ name: "provider", args: "" });
      await waitUntil(() => services.overlay.getState().kind === "picker");
      const state = services.overlay.getState();
      expect(state.kind).toBe("picker");
      if (state.kind === "picker") {
        const values = state.request.options.map((o) => o.value);
        expect(values).toContain("__remove_custom_provider__");
      }
      services.overlay.close();
    } finally {
      const { removeCustomProvider } = await import("../../../src/store/config.js");
      removeCustomProvider("removeme");
    }
  });

  it("remove-custom-provider flow deletes the definition after confirm", async () => {
    const { addCustomProvider, getCustomProviders } = await import(
      "../../../src/store/config.js"
    );
    addCustomProvider({
      id: "doomed",
      displayName: "Doomed",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "m1",
    });
    const services = buildServices();
    // 1. Pick "remove custom provider" from /provider.
    await services.commands.dispatch({ name: "provider", args: "" });
    await waitUntil(() => services.overlay.getState().kind === "picker");
    services.overlay.selectPicker("__remove_custom_provider__");
    // 2. Pick the custom provider to remove.
    await waitUntil(() => services.overlay.getState().kind === "picker");
    services.overlay.selectPicker("doomed");
    // 3. Confirm the reset prompt.
    await waitUntil(() => services.overlay.getState().kind === "confirm");
    services.overlay.answerConfirm(true);
    await waitUntil(() => services.overlay.getState().kind === "none");
    expect(getCustomProviders().some((d) => d.id === "doomed")).toBe(false);
  });

  afterEach(() => {
    updateConfig({ disableKeychain: false, permissions: "default" });
  });
});
