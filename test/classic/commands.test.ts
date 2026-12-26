import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { slashCommands } from "../../src/app/commands/catalog.js";
import { normalizeCommandName } from "../../src/app/commands/command.js";
import { buildDefaultCommandRegistry } from "../../src/app/commands/registry.js";
import { getConfig, getSubagentModelChain, updateConfig } from "../../src/store/config.js";
import { purgeSession, upsertSession } from "../../src/store/history.js";
import { loadScopeForSession, scopeTargetStatus } from "../../src/store/scope.js";
import type { AppServices } from "../../src/ui-core/bootstrap/composition-root.js";
import { createHarness, type Harness, type HarnessOptions } from "./app/harness.js";

const SANDBOX_KEYS = [
  "CLAI_DATA_DIR",
  "CLAI_HISTORY_DIR",
  "CLAI_CONFIG_DIR",
  "CLAI_SCOPE_FILE",
  "CLAI_PLAN_FILE",
  "CLAI_DISABLE_KEYCHAIN",
] as const;

let sandbox: string;
const savedEnv = new Map<string, string | undefined>();
const cwdAtStart = process.cwd();

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "clai-classic-commands-"));
  mkdirSync(join(sandbox, "data"), { recursive: true });
  for (const key of SANDBOX_KEYS) savedEnv.set(key, process.env[key]);
  process.env.CLAI_DATA_DIR = join(sandbox, "data");
  process.env.CLAI_HISTORY_DIR = join(sandbox, "data", "history");
  process.env.CLAI_CONFIG_DIR = sandbox;
  process.env.CLAI_SCOPE_FILE = join(sandbox, "scope.json");
  process.env.CLAI_PLAN_FILE = join(sandbox, "plan.json");
  process.env.CLAI_DISABLE_KEYCHAIN = "1";
});

afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.chdir(cwdAtStart);
  rmSync(sandbox, { recursive: true, force: true });
});

let harness: Harness | undefined;

function open(options: HarnessOptions = {}): Harness {
  harness = createHarness({ ...options, commands: true });
  return harness;
}

beforeEach(() => {
  updateConfig({
    disableKeychain: true,
    freeOnly: false,
    providerFallback: false,
    rtk: false,
    privateMode: false,
    permissions: "default",
  });
});

afterEach(() => {
  harness?.dispose();
  harness = undefined;
  process.chdir(cwdAtStart);
  updateConfig({
    freeOnly: false,
    providerFallback: false,
    rtk: false,
    privateMode: false,
    permissions: "default",
  });
});

async function run(
  services: AppServices,
  name: string,
  args = "",
): Promise<boolean> {
  return services.commands.dispatch({ name, args });
}

function notices(services: AppServices): readonly string[] {
  return services.toast.getToasts().map((toast) => toast.message);
}

function noticed(services: AppServices, fragment: string): boolean {
  return notices(services).some((message) => message.includes(fragment));
}

/**
 * Every entry asserts observable state after dispatch — session, config,
 * transcript, or overlay — never merely that the name resolved.
 */
const covered = new Set<string>();

function spec(
  names: readonly string[],
  title: string,
  body: () => Promise<void> | void,
): void {
  for (const name of names) covered.add(normalizeCommandName(name));
  it(title, body);
}

describe("classic command parity (W12)", () => {
  spec(["ask", "agent"], "/ask and /agent switch mode for this session only", async () => {
    const { services } = open();
    await run(services, "ask");
    expect(services.session.getState().mode).toBe("ask");
    expect(getConfig()).not.toHaveProperty("defaultMode");
    await run(services, "agent");
    expect(services.session.getState().mode).toBe("agent");
    expect(getConfig()).not.toHaveProperty("defaultMode");
  });

  spec(
    ["identity", "dev", "developer", "hacker", "hack", "operator", "sec", "redteam"],
    "/identity and aliases switch identity and persist defaults",
    async () => {
      const { services } = open();
      updateConfig({ defaultIdentity: "developer" });
      await run(services, "hacker");
      expect(services.session.getState().identity).toBe("hacker");
      expect(getConfig().defaultIdentity).toBe("developer");
      await run(services, "identity", "default developer");
      expect(services.session.getState().identity).toBe("developer");
      expect(getConfig().defaultIdentity).toBe("developer");
      await run(services, "identity", "status");
      expect(noticed(services, "identity: Developer")).toBe(true);
      await run(services, "identity");
      const picker = services.overlay.getState();
      expect(picker.kind).toBe("picker");
      if (picker.kind === "picker") {
        expect(picker.request.options.map((option) => option.value)).toEqual(["developer", "hacker"]);
        services.overlay.selectPicker("hacker");
      }
      expect(services.session.getState().identity).toBe("hacker");
      await run(services, "dev");
      expect(services.session.getState().identity).toBe("developer");
      await run(services, "hack");
      expect(services.session.getState().identity).toBe("hacker");
      await run(services, "operator");
      expect(services.session.getState().identity).toBe("hacker");
      await run(services, "sec");
      expect(services.session.getState().identity).toBe("hacker");
      await run(services, "redteam");
      expect(services.session.getState().identity).toBe("hacker");
      await run(services, "developer");
      expect(services.session.getState().identity).toBe("developer");
      await run(services, "identity", "default hacker");
      expect(services.session.getState().identity).toBe("hacker");
      expect(getConfig().defaultIdentity).toBe("hacker");
      await run(services, "identity", "default developer");
      expect(getConfig().defaultIdentity).toBe("developer");
      await run(services, "identity", "nope");
      expect(noticed(services, "unknown identity: nope")).toBe(true);
    },
  );

  spec(["settings"], "/settings keeps preferences open while applying changes", async () => {
    const { services } = open();
    updateConfig({ saveToolOutputs: false });
    await run(services, "settings");
    const state = services.overlay.getState();
    expect(state.kind).toBe("picker");
    if (state.kind === "picker") {
      expect(state.request.options[0]?.label).toBe("Save command outputs · Off");
    }
    services.overlay.adjustPicker("save-tool-outputs", 1);
    expect(getConfig().saveToolOutputs).toBe(true);
    services.overlay.selectPicker("save-tool-outputs");
    expect(getConfig().saveToolOutputs).toBe(false);
    expect(services.overlay.getState().kind).toBe("picker");
    services.overlay.close();
    await run(services, "settings", "invalid");
    expect(noticed(services, "usage: /settings")).toBe(true);
    expect(services.overlay.isOpen()).toBe(false);
  });

  spec(["model"], "/model <name> applies the model to the session", async () => {
    const { services } = open();
    await run(services, "model", "gpt-4o-mini");
    expect(services.session.getState().model).toBe("gpt-4o-mini");
  });

  spec(["models"], "/models raises the sticky cross-provider fetch toast", async () => {
    const { services } = open();
    await run(services, "models");
    const fetching = services.toast
      .getToasts()
      .find((toast) => toast.key === "models-fetch");
    expect(fetching).toBeDefined();
    expect(fetching?.sticky).toBe(true);
    expect(fetching?.message).toContain("collecting models");
  });

  spec(["provider"], "/provider <id> switches provider", async () => {
    const { services } = open();
    expect(services.commands.resolve("use")).toBeUndefined();
    const savedKey = process.env.NVIDIA_API_KEY;
    process.env.NVIDIA_API_KEY = "nvapi-classic-commands-test";
    try {
      await run(services, "provider", "nvidia");
      await vi.waitFor(() => expect(services.session.getState().provider).toBe("nvidia"));
    } finally {
      if (savedKey === undefined) delete process.env.NVIDIA_API_KEY;
      else process.env.NVIDIA_API_KEY = savedKey;
    }
  });

  spec(["provider"], "/provider opens the provider picker", async () => {
    const { services } = open();
    await run(services, "provider");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("picker"));
  });

  spec(["set"], "/set with no arguments opens the credential picker", async () => {
    const { services } = open();
    void run(services, "set");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("picker"), { timeout: 5_000 });
  });

  spec(["unset"], "/unset with no arguments opens the credential picker", async () => {
    const { services } = open();
    void run(services, "unset");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("picker"));
  });

  spec(["keys"], "/keys opens the credential status pager", async () => {
    const { services } = open();
    await run(services, "keys");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("pager"));
    const overlay = services.overlay.getState();
    if (overlay.kind === "pager") expect(overlay.title).toBe("Credential status");
  });

  spec(["info"], "/info opens a provider info pager", async () => {
    const { services } = open();
    services.session.setProvider("nvidia");
    await run(services, "info");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("pager"));
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("pager");
    if (overlay.kind === "pager") expect(overlay.title).toContain("nvidia");
  });

  spec(
    ["search", "search-provider"],
    "/search opens the search provider picker and the alias resolves",
    async () => {
      const { services } = open();
      expect(services.commands.resolve("search-provider")).toBe("search");
      await run(services, "search");
      const overlay = services.overlay.getState();
      expect(overlay.kind).toBe("picker");
      if (overlay.kind === "picker") expect(overlay.request.title).toMatch(/search/i);
    },
  );

  spec(["effort", "reasoning"], "/effort <level> changes only this session's thinking preference", async () => {
    const { services } = open();
    const defaults = { ...getConfig().thinking };
    expect(services.commands.resolve("reasoning")).toBe("effort");
    await run(services, "reasoning", "high");
    expect(services.session.getState().thinking).toMatchObject({ enabled: true, effort: "high" });
    expect(getConfig().thinking).toEqual(defaults);
    await run(services, "effort", "off");
    expect(services.session.getState().thinking.enabled).toBe(false);
    expect(getConfig().thinking).toEqual(defaults);
  });

  spec(["clear"], "/clear empties the transcript and abandons the session id", async () => {
    const { services } = open();
    services.session.loadHistory([{ role: "user", content: "hi" }]);
    const id = services.session.sessionId;
    const cleared = vi.spyOn(services.plan, "clear");
    await run(services, "clear");
    expect(services.session.messages).toHaveLength(0);
    expect(services.session.sessionId).not.toBe(id);
    expect(services.session.isPlanApproved()).toBe(false);
    expect(cleared).toHaveBeenCalled();
    expect(services.transcript.getState().order).toHaveLength(0);
    expect(noticed(services, "Session cleared")).toBe(true);
  });

  spec(["new"], "/new mints a new session id", async () => {
    const { services } = open();
    const before = services.session.sessionId;
    await run(services, "new");
    expect(services.session.sessionId).not.toBe(before);
    expect(services.session.isPlanApproved()).toBe(false);
    expect(noticed(services, "Fresh session")).toBe(true);
  });

  spec(["history"], "/history opens the session picker with the live session first", async () => {
    const { services } = open();
    services.session.loadHistory([{ role: "user", content: "hi" }]);
    await run(services, "history");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("picker"));
    const overlay = services.overlay.getState();
    if (overlay.kind === "picker") {
      expect(overlay.request.options[0]?.value).toBe("__current__");
    }
  });

  it("routes a history switch through the durable client while current work is running", async () => {
    const targetId = `switch-target-${Date.now()}`;
    await upsertSession(targetId, [
      { role: "user", content: "target prompt" },
      { role: "assistant", content: "target answer" },
    ]);
    const requestSessionSwitch = vi.fn(() => true);
    const { services } = open({ requestSessionSwitch });
    services.session.loadHistory([{ role: "user", content: "current work" }]);
    const currentId = services.session.sessionId;
    const currentState = services.session.getState();
    const state = vi
      .spyOn(services.session, "getState")
      .mockImplementation(() => ({ ...currentState, running: true }));
    await run(services, "history");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("picker"));
    const overlay = services.overlay.getState();
    if (overlay.kind === "picker") overlay.onSelect(targetId);
    await vi.waitFor(() =>
      expect(requestSessionSwitch).toHaveBeenCalledWith(targetId, false),
    );
    expect(services.session.sessionId).toBe(currentId);
    state.mockRestore();
    await purgeSession(targetId);
  });

  spec(["save"], "/save reports nothing to save, then persists once there is history", async () => {
    const { services } = open();
    await run(services, "save");
    await vi.waitFor(() => expect(noticed(services, "nothing to save yet")).toBe(true));
    services.session.loadHistory([{ role: "user", content: "hi" }]);
    await run(services, "save", "named-session");
    await vi.waitFor(() =>
      expect(noticed(services, `saved session ${services.session.sessionId}`)).toBe(true),
    );
  });

  spec(["reset"], "/reset clears saved history in the sandboxed store", async () => {
    const { services } = open();
    await run(services, "reset");
    await vi.waitFor(() => expect(noticed(services, "history cleared")).toBe(true));
  });

  spec(["cwd"], "/cwd reports and changes the working directory", async () => {
    const { services } = open();
    await run(services, "cwd");
    expect(noticed(services, `cwd: ${process.cwd()}`)).toBe(true);
    await run(services, "cwd", sandbox);
    expect(process.cwd()).toContain(sandbox.replace(/^\/private/, ""));
    await run(services, "cwd", join(sandbox, "does-not-exist"));
    expect(noticed(services, "no such directory")).toBe(true);
  });

  spec(["allow", "disallow"], "/allow and /disallow manage the session allow-list", async () => {
    const { services } = open();
    await run(services, "allow", "shell.exec");
    expect(services.session.allowedTools()).toContain("shell.exec");
    await run(services, "disallow", "shell.exec");
    expect(services.session.allowedTools()).not.toContain("shell.exec");
  });

  spec(["think", "thinking"], "/think toggles global thinking expansion", async () => {
    const { services } = open();
    expect(services.commands.resolve("thinking")).toBe("think");
    await run(services, "thinking");
    expect(services.transcript.getState().expandThinkingGlobal).toBe(true);
    await run(services, "think");
    expect(services.transcript.getState().expandThinkingGlobal).toBe(false);
  });

  spec(["output"], "/output reports when no tool output exists yet", async () => {
    const { services } = open();
    await run(services, "output");
    expect(noticed(services, "no tool output yet")).toBe(true);
    expect(services.transcript.getState().expandOutputGlobal).toBe(false);
  });

  spec(["jobs"], "/jobs opens the jobs panel", async () => {
    const { services } = open();
    expect(services.commands.resolve("jobs")).toBe("jobs");
    await run(services, "jobs");
    expect(services.overlay.getState().kind).toBe("jobs");
  });

  spec(["freeonly", "fallback"], "/freeonly and /fallback toggle config", async () => {
    const { services } = open();
    await run(services, "freeonly", "on");
    expect(getConfig().freeOnly).toBe(true);
    await run(services, "fallback", "on");
    expect(getConfig().providerFallback).toBe(true);
    await run(services, "freeonly");
    expect(noticed(services, "freeOnly=true")).toBe(true);
  });

  spec(["fallback"], "/fallback with no args opens the on/off picker", async () => {
    const { services } = open();
    await run(services, "fallback");
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("picker");
    if (overlay.kind !== "picker") return;
    const options = overlay.request.options;
    expect(options.map((o) => o.value)).toEqual(["on", "off"]);
    expect(options.find((o) => o.value === "off")?.active).toBe(true);
    overlay.onSelect("on");
    expect(getConfig().providerFallback).toBe(true);
  });

  spec(["compact"], "/compact reports when there is nothing to compact", async () => {
    const { services } = open();
    await run(services, "compact");
    await vi.waitFor(() => expect(noticed(services, "nothing to compact yet")).toBe(true));
  });

  spec(["context"], "/context reports message and token estimates", async () => {
    const { services } = open();
    services.session.loadHistory([
      { role: "user", content: "hello world" },
      { role: "assistant", content: "hi there" },
    ]);
    await run(services, "context");
    expect(notices(services).some((message) => /context: 2 messages/.test(message))).toBe(true);
  });

  spec(["plan", "view-plan"], "/plan switches mode; /view-plan reports no plan without changing mode", async () => {
    const { services } = open();
    await run(services, "plan");
    expect(services.session.getState().mode).toBe("plan");
    expect(getConfig()).not.toHaveProperty("defaultMode");
    await run(services, "plan", "off");
    expect(services.session.getState().mode).toBe("agent");
    await run(services, "view-plan");
    await vi.waitFor(() => expect(noticed(services, "no active plan yet")).toBe(true));
    expect(services.session.getState().mode).toBe("agent");
    expect(getConfig()).not.toHaveProperty("defaultMode");
    expect(services.overlay.getState().kind).toBe("none");
  });

  it("/view-plan opens the existing plan in classic without changing mode", async () => {
    const { services } = open();
    const current = vi.spyOn(services.plan, "current").mockReturnValue({
      sessionId: services.session.sessionId,
      goal: "Classic plan",
      detail: "Display existing work",
      tasks: [],
      status: "draft",
      kind: "coding",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    try {
      await run(services, "ask");
      await run(services, "view-plan");
      await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("pager"));
      const overlay = services.overlay.getState();
      if (overlay.kind !== "pager") throw new Error("Expected plan pager");
      expect(overlay.title).toContain("Classic plan");
      expect(overlay.body).toContain("Display existing work");
      expect(services.session.getState().mode).toBe("ask");
      expect(getConfig()).not.toHaveProperty("defaultMode");
    } finally {
      current.mockRestore();
    }
  });

  spec(["implement"], "/implement is inert without an approved plan", async () => {
    const { services } = open();
    await run(services, "implement");
    expect(services.plan.current()).toBeUndefined();
    expect(services.session.isPlanApproved()).toBe(false);
    expect(services.session.getState().mode).toBe("agent");
  });

  spec(["discard"], "/discard reports when there is no active plan", async () => {
    const { services } = open();
    await run(services, "discard");
    await vi.waitFor(() => expect(noticed(services, "no active plan to discard")).toBe(true));
  });

  spec(["goal"], "/goal sets, reports, pauses and clears the session goal", async () => {
    const { services } = open();
    await run(services, "goal", "clear");
    await vi.waitFor(() => expect(noticed(services, "No goal set")).toBe(true));
    services.session.setMode("plan");
    await run(services, "goal", '"all tests pass"');
    expect(services.session.getState().goal).toMatchObject({ objective: "all tests pass", status: "active" });
    await run(services, "goal", "pause");
    expect(services.session.getState().goal).toMatchObject({ status: "paused", resumeOnPrompt: false });
    await run(services, "goal");
    expect(services.overlay.getState().kind).toBe("pager");
    services.overlay.close();
    await run(services, "goal", "off");
    expect(services.session.getState().goal).toBeUndefined();
  });

  spec(["scope"], "/scope opens the scope editor and /scope clear disables scoping", async () => {
    const { services } = open();
    void run(services, "scope");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("scope-editor"));
    services.overlay.close();
    await run(services, "scope", "clear");
    await vi.waitFor(() => expect(noticed(services, "engagement scope cleared")).toBe(true));
    await run(services, "scope", "status");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("pager"));
    services.overlay.close();
    await run(services, "scope", "new =lab.example");
    await vi.waitFor(() => expect(noticed(services, "scope saved for this session · =lab.example")).toBe(true));
    await run(services, "scope", "add --targets '*.apps.example, =aux.example' --exclude '*.private.apps.example'");
    const loaded = async () => loadScopeForSession(services.session.sessionId);
    await vi.waitFor(async () => expect(await loaded()).toMatchObject({
      authorizedTargets: ["=lab.example", "*.apps.example", "=aux.example"],
      excludedTargets: ["*.private.apps.example"],
    }));
    const saved = (await loaded())!;
    expect(scopeTargetStatus("inner.private.apps.example", saved)).toBe("excluded");
    await run(services, "scope", "add --targets '*.PRIVATE.apps.example.'");
    await vi.waitFor(() => expect(noticed(services, "both In scope and Excluded")).toBe(true));
    expect(await loaded()).toEqual(saved);
    await run(services, "scope", "set 192.0.2.7/33");
    await vi.waitFor(() => expect(noticed(services, "Invalid target")).toBe(true));
    await run(services, "scope", "inherit");
    await vi.waitFor(() => expect(noticed(services, "inherits the default engagement scope")).toBe(true));
  });

  spec(["privacy"], "/privacy on|status|off drives private mode", async () => {
    const { services } = open();
    await run(services, "privacy", "on");
    await vi.waitFor(() => expect(getConfig().privateMode).toBe(true));
    await run(services, "privacy", "status");
    await vi.waitFor(() => expect(noticed(services, "private mode: on")).toBe(true));
    await run(services, "privacy", "off");
    await vi.waitFor(() => expect(getConfig().privateMode).toBe(false));
  });

  spec(["permissions"], "/permissions sets the mode directly and offers a picker", async () => {
    const { services } = open();
    await run(services, "permissions", "allow-all");
    expect(getConfig().permissions).toBe("allow-all");
    await run(services, "permissions");
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("picker");
    if (overlay.kind === "picker") expect(overlay.request.title).toBe("Permissions");
  });

  spec(["update"], "/update reports the result of the updates port", async () => {
    const { services } = open();
    await run(services, "update");
    await vi.waitFor(() => expect(notices(services).length).toBeGreaterThan(0));
  });

  spec(["minimise", "minimize", "minmize"], "minimise commands request durable detach", async () => {
    const requestMinimise = vi.fn(() => true);
    const { services } = open({ requestMinimise });
    expect(services.commands.resolve("minimize")).toBe("minimise");
    expect(services.commands.resolve("minmize")).toBe("minimise");
    await run(services, "minimize");
    expect(requestMinimise).toHaveBeenCalledOnce();
  });

  spec(["redraw", "refresh"], "/redraw and its /refresh alias repaint the screen", async () => {
    const requestRedraw = vi.fn(() => true);
    const { services } = open({ requestRedraw });
    expect(services.commands.resolve("refresh")).toBe("redraw");
    await run(services, "refresh");
    expect(requestRedraw).toHaveBeenCalledOnce();
  });

  spec(["exit", "quit"], "/exit and its /quit alias request a clean shutdown", async () => {
    const requestExit = vi.fn();
    const { services } = open({ requestExit });
    expect(services.commands.resolve("quit")).toBe("exit");
    await run(services, "quit");
    expect(requestExit).toHaveBeenCalledOnce();
  });

  spec(["help"], "/help opens the pager with generated command reference", async () => {
    const { services } = open();
    await run(services, "help");
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("pager");
    if (overlay.kind === "pager") {
      expect(overlay.title).toContain("Command");
      expect(overlay.body).toContain("/model");
      expect(overlay.body).toContain("/jobs");
      expect(overlay.body).toContain("## Extensions");
      expect(overlay.body).toContain("/mcp");
      expect(overlay.body).toContain(".clai/mcp.json");
      expect(overlay.body).toContain("off by default");
    }
  });

  spec(["shortcuts"], "/shortcuts opens the pager with generated key reference", async () => {
    const { services } = open();
    await run(services, "shortcuts");
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("pager");
    if (overlay.kind === "pager") {
      expect(overlay.title).toBe("Keyboard shortcuts");
      expect(overlay.body.length).toBeGreaterThan(0);
    }
  });

  spec(["prompts"], "/prompts opens the shared disk pager with prompt metadata", async () => {
    const { services } = open();
    await services.session.promptHistory.append({
      content: "Research the cache prefix", timestamp: 1791110400000,
      provider: "codex", model: "prompt-model", effort: "high",
    });
    await run(services, "prompts");
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("pager");
    if (overlay.kind === "pager") {
      expect(overlay.title).toBe("Session prompts");
      expect(overlay.markdown).toBe("force");
      expect((await overlay.source!.readPage(0)).body).toContain("Research the cache prefix");
    }
  });

  spec(["skills"], "/skills opens the skill picker, or explains where skills live", async () => {
    const { services } = open();
    await run(services, "skills");
    await vi.waitFor(() => {
      const overlay = services.overlay.getState();
      if (overlay.kind === "picker") {
        expect(overlay.request.title).toContain("Skills");
        return;
      }
      expect(notices(services).some((text) => /skill/i.test(text))).toBe(true);
    });
  });

  spec(["mcp"], "/mcp opens the shared server picker with project configuration actions", async () => {
    // Discovery must not reach this repo's own .clai/mcp.json: a real remote
    // server there would make the picker wait on a live connection.
    process.chdir(sandbox);
    const { services } = open();
    void run(services, "mcp");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("picker"));
    const overlay = services.overlay.getState();
    if (overlay.kind === "picker") {
      expect(overlay.request.title).toContain(".clai/mcp.json");
      expect(overlay.request.options.map((option) => option.label)).toEqual(
        expect.arrayContaining(["add MCP server", "MCP tools off"]),
      );
    }
  });

  spec(["changes"], "/changes opens the session file-change pager", async () => {
    const { services } = open();
    await run(services, "changes");
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("pager");
    if (overlay.kind === "pager") {
      expect(overlay.title).toBe("Session changes");
      expect(overlay.body).toContain("No line changes recorded in this session.");
      expect(overlay.source?.path).toBe(`memory://session-changes/${services.session.sessionId}`);
    }
  });

  spec(["usage"], "/usage opens the formatted pager with the session token ledger", async () => {
    const { services } = open();
    await run(services, "usage");
    const overlay = services.overlay.getState();
    expect(overlay.kind).toBe("pager");
    if (overlay.kind === "pager") {
      expect(overlay.title).toContain("usage");
      expect(overlay.markdown).toBe("force");
      expect(overlay.body).toContain("# Session usage");
    }
  });

  spec(["orchestrator"], "/orchestrator shows status and toggles delegation from its picker", async () => {
    const { services } = open();
    await run(services, "orchestration");
    expect(services.session.subagents.enabled).toBe(false);
    const opened = services.overlay.getState();
    expect(opened.kind).toBe("picker");
    if (opened.kind === "picker") {
      expect(opened.request.title).toBe("Orchestration · off");
      expect(opened.request.options.map((option) => option.value)).toEqual(["on", "off", "models", "strategy"]);
    }
    services.overlay.selectPicker("on");
    expect(services.overlay.getState().kind).toBe("none");
    expect(services.session.subagents.enabled).toBe(true);
    await run(services, "orchestration", "status");
    expect(noticed(services, "Orchestration on")).toBe(true);
    expect(services.session.subagents.enabled).toBe(true);
    await run(services, "orchestration", "off");
    expect(services.session.subagents.enabled).toBe(false);
    await run(services, "orchestration", "models");
    const modelEditor = services.overlay.getState();
    expect(modelEditor.kind).toBe("keys-editor");
    if (modelEditor.kind === "keys-editor") {
      expect(modelEditor.request.addViaPicker).toBe(true);
      expect(modelEditor.request.itemLabel).toBe("model");
    }
    services.overlay.answerKeys(undefined);
  });

  it("persists model editor active and disabled rows and resets the chain", async () => {
    const { services } = open();
    updateConfig({ subagentModels: undefined });
    await run(services, "orchestrator", "models");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("keys-editor"));
    services.overlay.answerKeys({
      action: "save",
      rows: [
        { slotId: "free\u001ffree-1/primary", value: "free / free-1/primary", disabled: false },
        { slotId: "free\u001ffree-2/fallback", value: "free / free-2/fallback", disabled: true },
      ],
      activeIndex: 1,
    });
    await vi.waitFor(() => expect(getSubagentModelChain()).toEqual({
      entries: [
        { provider: "free", model: "free-1/primary" },
        { provider: "free", model: "free-2/fallback", disabled: true },
      ],
      activeIndex: 1,
    }));
    expect(noticed(services, "applies to new attempts")).toBe(true);

    await run(services, "orchestrator", "models");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("keys-editor"));
    services.overlay.answerKeys({ action: "reset" });
    await vi.waitFor(() => expect(getSubagentModelChain()).toBeUndefined());
    expect(noticed(services, "subagent models reset")).toBe(true);
  });

  spec(["rtk"], "/rtk shows status and toggles output compression from its picker", async () => {
    const { services } = open();
    await run(services, "rtk");
    const opened = services.overlay.getState();
    expect(opened.kind).toBe("picker");
    if (opened.kind === "picker") {
      expect(opened.request.title).toBe("RTK · off");
      expect(opened.request.options.map((option) => option.value)).toEqual(["on", "off", "refresh"]);
      expect(opened.request.options.find((option) => option.active)?.value).toBe("off");
    }
    services.overlay.selectPicker("on");
    expect(services.overlay.getState().kind).toBe("none");
    expect(getConfig().rtk).toBe(true);
    await vi.waitFor(() => expect(noticed(services, "RTK on")).toBe(true));
    await run(services, "rtk", "status");
    expect(noticed(services, "RTK · on")).toBe(true);
    await run(services, "rtk", "off");
    expect(getConfig().rtk).toBe(false);
    expect(noticed(services, "RTK off")).toBe(true);
    await run(services, "rtk", "sideways");
    expect(noticed(services, "usage: /rtk")).toBe(true);
    expect(getConfig().rtk).toBe(false);
  });

  spec(["rea"], "/rea offers private setup and opens its workflow without starting analysis", async () => {
    const { services } = open();
    await run(services, "rea");
    await vi.waitFor(() => {
      const state = services.overlay.getState();
      expect(state.kind).toBe("picker");
      if (state.kind !== "picker") throw new Error("Expected REA picker");
      expect(state.request.title).toBe("REA · Reverse Engineer Anything");
      expect(state.request.options.map((option) => option.value)).toEqual(["refresh", "setup", "off", "guide"]);
    });
    services.overlay.selectPicker("guide");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("pager"));
    const state = services.overlay.getState();
    if (state.kind !== "pager") throw new Error("Expected REA workflow");
    expect(state.title).toBe("REA · Reverse Engineer Anything");
    expect(state.markdown).toBe("force");
    expect(state.body).toContain("## Troubleshooting");
    expect(state.body).toContain("mcp.tools");
    expect(services.mcp.getState().snapshot.statuses.some((server) => server.name === "clai-rea")).toBe(false);
    services.overlay.close();
  });

  spec(["setup"], "/setup submits a prompt that installs the superman tooling inventory", async () => {
    const { services } = open();
    type SubmitResult = Awaited<ReturnType<AppServices["session"]["submit"]>>;
    const submit = vi
      .spyOn(services.session, "submit")
      .mockResolvedValue({ status: "completed" } as SubmitResult);
    await run(services, "setup", "only the recon tools");
    expect(submit).toHaveBeenCalledTimes(1);
    const prompt = submit.mock.calls[0]?.[0] ?? "";
    expect(prompt).toContain("references/tooling-by-phase.md");
    expect(prompt).toContain("Tool inventory (the /setup list)");
    expect(prompt).toContain("Additional instructions: only the recon tools");
  });

  spec(["creds"], "/creds opens the encrypted credential picker without revealing stored text", async () => {
    const { services } = open();
    await run(services, "creds");
    await vi.waitFor(() => expect(services.overlay.getState().kind).toBe("picker"));
    const state = services.overlay.getState();
    if (state.kind === "picker") {
      expect(state.request.title).toBe("Credentials · encrypted local store");
      expect(state.request.options.map((option) => option.value)).toEqual(expect.arrayContaining(["add", "sudo"]));
    }
    services.overlay.close();
  });

  spec(["subagents"], "/subagents opens the shared picker and returns to the main conversation", async () => {
    const { services } = open();
    await run(services, "subagents");
    const state = services.overlay.getState();
    expect(state.kind).toBe("picker");
    if (state.kind === "picker") expect(state.request.options[0]?.value).toBe("main");
    services.overlay.selectPicker("main");
    expect(services.overlay.getState().kind).toBe("none");
  });

  it("exercises every catalogue command, aliases included", () => {
    const registry = buildDefaultCommandRegistry();
    const missing = slashCommands
      .map((entry) => normalizeCommandName(entry.command))
      .filter((name) => !covered.has(name));
    expect(missing).toEqual([]);
    for (const name of covered) expect(registry.has(name)).toBe(true);
  });
});
