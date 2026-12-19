import { describe, expect, it, vi } from "vitest";

import { handleReasoning } from "../../src/ui-core/commands/picker-commands.js";
import { buildDefaultCommandRegistry } from "../../src/app/commands/registry.js";
import { clearModelCatalogFacts, registerModelCatalogFacts, registerWireRejectionEfforts, resetReasoningKnowledge } from "../../src/llm/capabilities.js";
import { rememberMainEffort } from "../../src/llm/main-effort-discovery.js";
import { getConfig, setThinking } from "../../src/store/config.js";
import {
  createCompositionRoot,
  type AppServices,
} from "../../src/ui-core/bootstrap/composition-root.js";
import { detectCapabilities } from "../../src/ui-core/bootstrap/capabilities.js";
import { createTurnOutcome, type TurnOutcome } from "../../src/agent/turn-outcome.js";
import type {
  AgentPort,
  RunTurnHandlers,
  RunTurnRequest,
} from "../../src/app/ports/agent-port.js";
import type { PersistencePort } from "../../src/app/ports/persistence-port.js";
import type { PickerOption } from "../../src/ui-core/state/types.js";

class SilentAgent implements AgentPort {
  async runTurn(
    _request: RunTurnRequest,
    _handlers: RunTurnHandlers,
  ): Promise<TurnOutcome> {
    return createTurnOutcome({
      status: "succeeded",
      answer: "",
      steps: 0,
      remainingCriteria: [],
    });
  }
}

const persistence: PersistencePort = {
  async saveSession() {},
  async loadPlan() {
    return undefined;
  },
  async savePlan() {},
  async deletePlan() {},
};

function makeServices(): AppServices {
  return createCompositionRoot({
    agent: new SilentAgent(),
    persistence,
    capabilities: detectCapabilities({
      env: { COLORTERM: "truecolor" },
      stdoutIsTTY: true,
      stdinIsTTY: true,
      columns: 120,
      rows: 40,
    }),
  });
}

function openEffortPicker(
  services: AppServices,
  provider: string,
  model: string,
): { title: string; options: readonly PickerOption[]; ultra: PickerOption | undefined } {
  services.session.setProvider?.(provider as never);
  services.session.setModel?.(model);
  let captured: { title: string; options: readonly PickerOption[] } | undefined;
  const openPicker = vi
    .spyOn(services.overlay, "openPicker")
    .mockImplementation((request) => {
      captured = {
        title: request.title ?? "",
        options: request.options as readonly PickerOption[],
      };
    });
  handleReasoning(services, { name: "effort", args: "" });
  openPicker.mockRestore();
  if (!captured) throw new Error("picker was not opened");
  const options = captured.options;
  const ultra = options.at(-1)?.value === "ultra" ? options.at(-1) : undefined;
  return { title: captured.title, options: ultra ? options.slice(0, -1) : options, ultra };
}

describe("/effort offers only what the route accepts", () => {
  it("shows exactly the advertised efforts for a route that publishes three", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "tokenrouter", "moonshotai/kimi-k3");
    const values = picker.options.map((option) => option.value);
    expect(values.filter((value) => value !== "off")).toEqual(["low", "high", "max"]);
  });

  it("offers no off entry when the route always generates reasoning", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "tokenrouter", "moonshotai/kimi-k3");
    expect(picker.options.map((option) => option.value)).not.toContain("off");
  });

  it("offers the whole scale when the route advertises nothing", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "ollama", "llama3.1:8b");
    expect(picker.options.map((option) => option.value)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("carries the provenance of the capability in the title", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "tokenrouter", "moonshotai/kimi-k3");
    expect(picker.title).toMatch(/via (observed|catalog|pattern|rejected|unknown)/);
  });
});

describe("/effort matches the selected gemini model", () => {
  it("offers gemini 3 flash the thinking levels it accepts and no higher alias", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "gemini", "gemini-3.5-flash");
    expect(picker.options.map((option) => option.value)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
    ]);
  });

  it("drops minimal for gemini 3 pro, which has no minimal thinking level", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "gemini", "gemini-3.1-pro");
    expect(picker.options.map((option) => option.value)).toEqual([
      "off",
      "low",
      "medium",
      "high",
    ]);
  });

  it("offers budget levels for gemini 2.5 flash", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "gemini", "gemini-2.5-flash");
    expect(picker.options.map((option) => option.value)).toEqual([
      "off",
      "low",
      "medium",
      "high",
    ]);
  });

  it("never offers off for gemini 2.5 pro, which cannot disable thinking", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "gemini", "gemini-2.5-pro");
    expect(picker.options.map((option) => option.value)).toEqual(["low", "medium", "high"]);
  });

  it("offers only off for a gemini model with no thinking config", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "gemini", "gemini-2.0-flash");
    expect(picker.options.map((option) => option.value)).toEqual(["off"]);
  });
});

describe("/effort on a route known not to reason", () => {
  it("offers only off when the route never returns reasoning", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "bynara", "ling-3.0-flash-free");
    expect(picker.options.map((option) => option.value)).toEqual(["off"]);
  });

  it("still offers the whole scale when support is merely unknown", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "ollama", "llama3.1:8b");
    expect(picker.options.map((option) => option.value)).toContain("medium");
  });
});


describe("/effort follows River model controls", () => {
  it.each([
    ["moonshotai/Kimi-K3", ["off", "low", "high", "max"]],
    ["deepseek-ai/DeepSeek-V4.1-Flash", ["off", "low", "high", "max"]],
    ["deepseek-ai/DeepSeek-V4.1-Flash-1017", ["off", "low", "high", "max"]],
    ["nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4", ["off", "medium", "high"]],
    ["Qwen/Qwen3.8-27B-FP8", ["off", "low", "medium", "xhigh"]],
  ])("offers the documented efforts for River %s", (model, expected) => {
    const services = makeServices();
    const picker = openEffortPicker(services, "river", model);
    expect(picker.options.map((option) => option.value)).toEqual(expected);
    expect(picker.title).not.toContain("always on");
  });

  it.each(["zai-org/GLM-5.3-Flash", "GLM-5.3"])("offers low, high and max without off for mandatory River %s", (model) => {
    const services = makeServices();
    const picker = openEffortPicker(services, "river", model);
    expect(picker.options.map((option) => option.value)).toEqual(["low", "high", "max"]);
  });
});

it("refreshes River effort choices from catalog metadata", () => {
  const services = makeServices();
  const model = "river/future-route";
  try {
    registerModelCatalogFacts("river", {
      id: model,
      reasoning: { supported: true, mandatory: true, supportedEfforts: ["low", "max"] },
    });
    expect(openEffortPicker(services, "river", model).options.map((option) => option.value)).toEqual(["low", "max"]);
    registerModelCatalogFacts("river", {
      id: model,
      reasoning: { supported: true, mandatory: false, supportedEfforts: ["none", "high"] },
    });
    expect(openEffortPicker(services, "river", model).options.map((option) => option.value)).toEqual(["off", "high"]);
  } finally {
    clearModelCatalogFacts();
  }
});

it.each(["high", "none"] as const)("marks the discovered River effort %s as active instead of a stale preference", (effort) => {
  const services = makeServices();
  const model = "deepseek-ai/DeepSeek-V4.1-Flash-1017";
  try {
    resetReasoningKnowledge();
    rememberMainEffort("river", model, "max", effort);
    registerWireRejectionEfforts("river", model, [effort]);
    services.session.setSessionThinking({ enabled: true, effort: "max" });
    const picker = openEffortPicker(services, "river", model);
    expect(picker.options.filter((option) => option.active).map((option) => option.value)).toEqual([
      effort === "none" ? "off" : effort,
    ]);
  } finally {
    resetReasoningKnowledge();
    services.dispose();
  }
});

it("routes /efforts to the same picker and handler as /effort", () => {
  const registry = buildDefaultCommandRegistry();
  expect(registry.parse("/efforts")).toEqual(registry.parse("/effort"));
  expect(registry.parse("/efforts max")).toEqual(registry.parse("/effort max"));
});

describe("/effort ultra", () => {
  it("is offered after the route's own efforts with a cost note", () => {
    const services = makeServices();
    const picker = openEffortPicker(services, "tokenrouter", "moonshotai/kimi-k3");
    expect(picker.ultra).toMatchObject({ value: "ultra", label: "ultra" });
    expect(picker.ultra?.description).toMatch(/highest effort.*orchestration.*costs more/);
  });

  it("is not offered when the route has no adjustable effort", () => {
    const services = makeServices();
    expect(openEffortPicker(services, "river", "deepseek-ai/DeepSeek-V4.1-Flash").options.some((option) => option.value === "ultra")).toBe(false);
  });

  it("requests the highest effort, turns orchestration on and restores it when left", () => {
    const services = makeServices();
    const notices = vi.spyOn(services.session, "notice");
    services.session.setProvider?.("ollama" as never);
    services.session.setModel?.("llama3.1:8b");
    expect(services.session.subagents.enabled).toBe(false);
    handleReasoning(services, { name: "effort", args: "ultra" });
    expect(services.session.getState().thinking).toMatchObject({ enabled: true, effort: "max", ultra: true });
    expect(services.session.subagents.enabled).toBe(true);
    expect(notices.mock.calls.map(([, text]) => text).join("\n")).toMatch(/ultra · highest that works[\s\S]*cost noticeably more/);
    handleReasoning(services, { name: "effort", args: "high" });
    expect(services.session.getState().thinking).toEqual({ enabled: true, effort: "high" });
    expect(services.session.subagents.enabled).toBe(false);
    services.dispose();
  });

  it("keeps ultra isolated from another open session and a subsequently opened one", () => {
    const initial = getConfig().thinking;
    const a = makeServices();
    const b = makeServices();
    try {
      handleReasoning(a, { name: "effort", args: "ultra" });
      expect(getConfig().thinking).toEqual(initial);
      const c = makeServices();
      try {
        for (const session of [b, c]) {
          expect(openEffortPicker(session, "ollama", "llama3.1:8b").ultra?.active).toBe(false);
          expect(session.session.subagents.enabled).toBe(false);
        }
        expect(openEffortPicker(a, "ollama", "llama3.1:8b").ultra?.active).toBe(true);
      } finally { c.dispose(); }
    } finally { a.dispose(); b.dispose(); }
  });

  it("names the resolved level for routes with a known ceiling", () => {
    const services = makeServices();
    const notices = vi.spyOn(services.session, "notice");
    services.session.setProvider?.("tokenrouter" as never);
    services.session.setModel?.("moonshotai/kimi-k3");
    handleReasoning(services, { name: "effort", args: "ultra" });
    expect(notices.mock.calls[0]?.[1]).toBe("thinking → ultra · max for tokenrouter/moonshotai/kimi-k3 · orchestration on");
    handleReasoning(services, { name: "effort", args: "off" });
    expect(services.session.getState().thinking.ultra).toBeUndefined();
    services.dispose();
  });

  it("keeps orchestration the user enabled when ultra is switched off", () => {
    const services = makeServices();
    services.session.setOrchestrationEnabled(true);
    handleReasoning(services, { name: "effort", args: "ultra" });
    handleReasoning(services, { name: "effort", args: "medium" });
    expect(services.session.subagents.enabled).toBe(true);
    services.dispose();
  });

  it.each([
    { enabled: true, effort: "max", ultra: true },
    { enabled: false, effort: "medium", ultra: false },
  ] as const)("starts fresh sessions at the model ceiling despite global setting %j", (legacy) => {
    const previous = getConfig().thinking;
    setThinking(legacy);
    const services = makeServices();
    try {
      const picker = openEffortPicker(services, "gemini", "gemini-3.5-flash");
      expect(picker.options.find((option) => option.active)?.value).toBe("high");
      expect(picker.ultra?.active).toBe(false);
      expect(services.session.subagents.enabled).toBe(false);
      services.session.setSessionThinking({ enabled: true, effort: "max", ultra: true });
      services.session.reset({ mintNewId: true });
      expect(services.session.getState().thinking).toEqual({ enabled: true, effort: "max" });
      expect(services.session.subagents.enabled).toBe(false);
      const next = openEffortPicker(services, "tokenrouter", "moonshotai/kimi-k3");
      expect(next.options.find((option) => option.active)?.value).toBe("max");
    } finally {
      services.dispose();
      setThinking({ ...previous, ultra: previous.ultra === true });
    }
  });
});
